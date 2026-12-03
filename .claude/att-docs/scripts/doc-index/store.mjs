// Opens the index database and keeps its tables.
//
// The database is one SQLite file per repository, shared by every worktree of it. Content
// is keyed by git blob hash, so a file that is the same in several worktrees is stored once.
// Everything in it is derived from tracked Markdown and can be deleted at any time: the
// next build writes it again.
//
//   blob         one row per indexed file content, with its provenance fields
//   section      one row per section of a blob
//   section_fts  FTS5 over heading path and text, stemmed words
//   section_tri  FTS5 over the same columns with the trigram tokenizer, for substrings
//   term         every word seen, for correcting a misspelled query word
//   meta         the schema version
//
// Both text indexes are external content tables over section, kept in step by triggers, so
// the text is stored once.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHUNKER_VERSION } from './chunk.mjs';

// Bumped when the tables change shape. A file written under another version is emptied.
export const SCHEMA_VERSION = 1;

// node:sqlite arrived in Node 22.5 and is in every 22.13 and later.
export const NODE_NEEDED = '22.13';

const BUSY_TIMEOUT_MS = 60_000;

const TABLES = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE blob (
    sha TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL,
    chunker_version INTEGER NOT NULL,
    source TEXT, revised TEXT, version TEXT, pages TEXT, converted TEXT
  ) WITHOUT ROWID;
  CREATE TABLE section (
    id INTEGER PRIMARY KEY,
    blob_sha TEXT NOT NULL REFERENCES blob(sha) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    heading_path TEXT NOT NULL,
    level INTEGER NOT NULL,
    line_start INTEGER NOT NULL,
    line_end INTEGER NOT NULL,
    page INTEGER,
    body TEXT NOT NULL
  );
  CREATE INDEX section_blob ON section (blob_sha);
  CREATE TABLE term (word TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE VIRTUAL TABLE section_fts USING fts5(
    heading_path, body, content='section', content_rowid='id',
    tokenize='porter unicode61');
  CREATE VIRTUAL TABLE section_tri USING fts5(
    heading_path, body, content='section', content_rowid='id', tokenize='trigram');
  CREATE TRIGGER section_ai AFTER INSERT ON section BEGIN
    INSERT INTO section_fts (rowid, heading_path, body)
      VALUES (new.id, new.heading_path, new.body);
    INSERT INTO section_tri (rowid, heading_path, body)
      VALUES (new.id, new.heading_path, new.body);
  END;
  CREATE TRIGGER section_ad AFTER DELETE ON section BEGIN
    INSERT INTO section_fts (section_fts, rowid, heading_path, body)
      VALUES ('delete', old.id, old.heading_path, old.body);
    INSERT INTO section_tri (section_tri, rowid, heading_path, body)
      VALUES ('delete', old.id, old.heading_path, old.body);
  END;
`;

const DROPS = ['section_ai', 'section_ad'].map((name) => `DROP TRIGGER IF EXISTS ${name};`)
  .concat(['section_fts', 'section_tri', 'section', 'blob', 'term', 'meta']
    .map((name) => `DROP TABLE IF EXISTS ${name};`)).join('\n');

// Thrown when this Node has no node:sqlite. The commands turn it into exit 2.
export class UnsupportedNodeError extends Error {
  constructor(found) {
    super(`doc-index needs Node ${NODE_NEEDED} or later for node:sqlite; this is ${found}`);
    this.name = 'UnsupportedNodeError';
  }
}

// The node:sqlite module. Node prints an experimental notice the first time it loads, which
// would land in the middle of search output, so that one notice is dropped.
export async function loadSqlite() {
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const text = typeof warning === 'string' ? warning : warning?.message ?? '';
    if (text.includes('SQLite is an experimental feature')) return;
    emit.call(process, warning, ...rest);
  };
  try {
    return await import('node:sqlite');
  } catch (error) {
    if (error?.code === 'ERR_UNKNOWN_BUILTIN_MODULE') {
      throw new UnsupportedNodeError(process.version);
    }
    throw error;
  } finally {
    process.emitWarning = emit;
  }
}

// The folder a repository's database files live in, under the user's cache folder. Each
// repository gets its own folder, named for the repository's folder and a hash of its git
// folder, so every worktree of one repository shares it and two repositories never do.
export function cacheDir(env = process.env, gitDir = '') {
  const cache = env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const base = path.basename(gitDir) === '.git' ? path.dirname(gitDir) : gitDir;
  const name = path.basename(base).replace(/[^A-Za-z0-9._-]/g, '_') || 'repo';
  const hash = crypto.createHash('sha256').update(gitDir).digest('hex').slice(0, 12);
  return path.join(cache, 'doc-index', `${name}-${hash}`);
}

// Where the database lives: DOC_INDEX_DB when set, otherwise a file in the repository's
// cache folder named for the schema version and the chunker version. gitDir is the git
// folder every worktree of the repository shares. Worktrees on commits that carry
// different versions each use their own file, so neither empties the other's index.
export function defaultDbPath(env = process.env, gitDir = '') {
  if (env.DOC_INDEX_DB) return path.resolve(env.DOC_INDEX_DB);
  return path.join(cacheDir(env, gitDir),
    `index-s${SCHEMA_VERSION}-c${CHUNKER_VERSION}.sqlite`);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Runs a statement, trying again while another connection holds the lock. The busy
// timeout covers ordinary reads and writes, and does not cover the switch to WAL mode on
// a file several sessions are creating at the same moment.
function execPatiently(db, sql) {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.exec(sql);
      return;
    } catch (error) {
      const locked = /database is locked|database table is locked/.test(error?.message ?? '');
      if (!locked || Date.now() > deadline) throw error;
      sleep(25);
    }
  }
}

function schemaVersion(db) {
  const table = db.prepare(
    "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (!table) return null;
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  return row ? Number(row.value) : null;
}

// Opens the database at dbPath, making the folder, the file and the tables when they are
// missing. Several sessions read and build at once, so the file runs in WAL mode and a
// writer waits for the lock instead of failing.
export async function openStore(dbPath = defaultDbPath()) {
  const { DatabaseSync } = await loadSqlite();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  execPatiently(db, 'PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  if (schemaVersion(db) !== SCHEMA_VERSION) {
    // BEGIN IMMEDIATE takes the write lock, so two sessions opening a new file at the same
    // moment make the tables once: the second one finds the version set and does nothing.
    execPatiently(db, 'BEGIN IMMEDIATE;');
    try {
      if (schemaVersion(db) !== SCHEMA_VERSION) {
        db.exec(DROPS);
        db.exec(TABLES);
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
          .run('schema_version', String(SCHEMA_VERSION));
      }
      db.exec('COMMIT;');
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
  }
  return db;
}

// Runs work inside one write transaction and returns what it returns.
export function inTransaction(db, work) {
  execPatiently(db, 'BEGIN IMMEDIATE;');
  try {
    const result = work();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }
}

const WORD = /[a-z][a-z0-9]{3,}/g;

// The words of a text that the term table keeps: lower case, four characters or more.
export function wordsOf(text) {
  return text.toLowerCase().match(WORD) ?? [];
}

// Stores one file's content: its blob row and its sections. Returns the number of sections
// written, or null when the blob is already there, which is how two builds running at once
// index each file once. Call it inside a transaction.
export function insertBlob(db, sha, bytes, chunkerVersion, chunked, seenWords = new Set()) {
  const { provenance, sections } = chunked;
  const added = db.prepare(`
    INSERT OR IGNORE INTO blob
      (sha, bytes, chunker_version, source, revised, version, pages, converted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    sha, bytes, chunkerVersion, provenance.source ?? null, provenance.revised ?? null,
    provenance.version ?? null, provenance.pages ?? null, provenance.converted ?? null);
  if (Number(added.changes) === 0) return null;
  const insert = db.prepare(`
    INSERT INTO section (blob_sha, ordinal, heading_path, level, line_start, line_end,
      page, body)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const term = db.prepare('INSERT OR IGNORE INTO term (word) VALUES (?)');
  for (const section of sections) {
    insert.run(sha, section.ordinal, section.headingPath, section.level, section.lineStart,
      section.lineEnd, section.page ?? null, section.body);
    for (const word of wordsOf(`${section.headingPath} ${section.body}`)) {
      if (seenWords.has(word)) continue;
      seenWords.add(word);
      term.run(word);
    }
  }
  return sections.length;
}

// Removes blobs and, through the cascade and the triggers, their sections and index rows.
export function deleteBlobs(db, shas) {
  const remove = db.prepare('DELETE FROM blob WHERE sha = ?');
  let removed = 0;
  for (const sha of shas) removed += Number(remove.run(sha).changes);
  return removed;
}

// Writes the term table again from the sections the database holds. Call it inside a
// transaction.
export function rebuildTerms(db) {
  db.exec('DELETE FROM term;');
  const term = db.prepare('INSERT OR IGNORE INTO term (word) VALUES (?)');
  const seen = new Set();
  for (const row of db.prepare('SELECT heading_path, body FROM section').all()) {
    for (const word of wordsOf(`${row.heading_path} ${row.body}`)) {
      if (seen.has(word)) continue;
      seen.add(word);
      term.run(word);
    }
  }
}

// Row counts, for --status.
export function counts(db) {
  const one = (sql) => Number(db.prepare(sql).get().n);
  return {
    blobs: one('SELECT count(*) AS n FROM blob'),
    sections: one('SELECT count(*) AS n FROM section'),
    terms: one('SELECT count(*) AS n FROM term'),
  };
}
