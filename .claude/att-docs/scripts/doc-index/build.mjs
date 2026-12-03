#!/usr/bin/env node
// Brings the index up to date for the worktree it runs in.
//
//   node scripts/doc-index/build.mjs            index every tracked Markdown file whose
//                                               content the database does not hold yet
//   node scripts/doc-index/build.mjs --full     empty the database first
//   node scripts/doc-index/build.mjs --prune    then drop content no worktree holds
//   node scripts/doc-index/build.mjs --status   print the counts and write nothing
//
// Content is read from git, by blob hash, so a file with uncommitted edits is indexed as
// it was last staged. The database path is DOC_INDEX_DB, or the repository's file in the
// cache folder store.mjs names. Exit codes: 0 done; 1 a failure while reading or writing;
// 2 bad arguments, a folder outside a git checkout, a kinds file that cannot be used, or a
// Node without node:sqlite.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CHUNKER_VERSION, chunk } from './chunk.mjs';
import { NotARepositoryError, commonDir, listMarkdown, readBlobs, repoRoot, worktreeRoots }
  from './git.mjs';
import { ConfigError, loadKinds } from './kinds.mjs';
import { UnsupportedNodeError, counts, defaultDbPath, deleteBlobs, inTransaction,
  insertBlob, openStore, rebuildTerms } from './store.mjs';

// Blobs read from git and written in one transaction. A batch holds its files in memory,
// and the largest tracked Markdown file is a few megabytes, so 200 stays small.
const BATCH = 200;

function heldShas(db) {
  return new Set(db.prepare('SELECT sha FROM blob').all().map((row) => row.sha));
}

// The distinct blob hashes of a worktree's tracked Markdown the database lacks.
export function missingShas(db, files) {
  const held = heldShas(db);
  return [...new Set(files.map((file) => file.sha))].filter((sha) => !held.has(sha));
}

// Indexes what the worktree at root holds and the database lacks. With full, everything
// is written again. Returns { files, indexed, sections }: tracked files, blobs written by
// this call, and their sections.
export function build(db, root, { full = false } = {}) {
  if (full) {
    inTransaction(db, () => {
      db.exec('DELETE FROM blob;');
      db.exec('DELETE FROM term;');
    });
  } else {
    // The default database is named for the chunker version, so this only finds rows in a
    // file DOC_INDEX_DB names. Content split by another version is dropped, and indexed
    // again below when this worktree holds it.
    inTransaction(db, () => {
      db.prepare('DELETE FROM blob WHERE chunker_version <> ?').run(CHUNKER_VERSION);
    });
  }
  const files = listMarkdown(root);
  const missing = missingShas(db, files);
  const seenWords = new Set();
  let indexed = 0;
  let sections = 0;
  for (let at = 0; at < missing.length; at += BATCH) {
    const batch = missing.slice(at, at + BATCH);
    const contents = readBlobs(root, batch);
    const chunked = batch.map((sha) => {
      const content = contents.get(sha);
      return { sha, bytes: content.length, parts: chunk(content.toString('utf8')) };
    });
    inTransaction(db, () => {
      for (const { sha, bytes, parts } of chunked) {
        // Null means another build wrote this blob while this one was reading it.
        const written = insertBlob(db, sha, bytes, CHUNKER_VERSION, parts, seenWords);
        if (written === null) continue;
        indexed += 1;
        sections += written;
      }
    });
  }
  return { files: files.length, indexed, sections };
}

// Drops the content no worktree of the repository holds. A worktree whose folder is gone
// or unreadable holds nothing. Returns the number of blobs removed.
export function prune(db, root) {
  const held = new Set();
  for (const worktree of worktreeRoots(root)) {
    if (!fs.existsSync(worktree)) continue;
    for (const file of listMarkdown(worktree)) held.add(file.sha);
  }
  const unheld = [...heldShas(db)].filter((sha) => !held.has(sha));
  return inTransaction(db, () => {
    const removed = deleteBlobs(db, unheld);
    // A word only the dropped content held would otherwise still read as correctly spelled.
    if (removed > 0) rebuildTerms(db);
    return removed;
  });
}

// What --status prints: the database's counts and how much of this worktree it lacks.
export function status(db, root, dbPath) {
  const files = listMarkdown(root);
  const size = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
  return {
    database: dbPath, bytes: size, ...counts(db), files: files.length,
    missing: missingShas(db, files).length,
  };
}

const FLAGS = ['--full', '--prune', '--status'];

// The exit code a thrown error maps to, with its message printed.
export function reportError(error, stderr = process.stderr) {
  const usage = error instanceof UnsupportedNodeError || error instanceof NotARepositoryError
    || error instanceof ConfigError;
  stderr.write(`doc-index: ${error.message}\n`);
  return usage ? 2 : 1;
}

export async function main(argv, { cwd = process.cwd(), env = process.env,
  stdout = process.stdout, stderr = process.stderr } = {}) {
  const unknown = argv.filter((arg) => !FLAGS.includes(arg));
  if (unknown.length > 0) {
    stderr.write(`doc-index: unknown argument ${unknown[0]}\n`
      + 'usage: build.mjs [--full] [--prune] [--status]\n');
    return 2;
  }
  let db;
  try {
    const root = repoRoot(cwd);
    // The build stores no kinds, and reads the file only to report one that the next
    // search would refuse.
    loadKinds(root, env);
    const dbPath = defaultDbPath(env, commonDir(root));
    if (argv.includes('--status') && !fs.existsSync(dbPath)) {
      // Opening would create the file, and --status writes nothing.
      const report = { database: dbPath, bytes: 0, blobs: 0, sections: 0, terms: 0 };
      const files = listMarkdown(root);
      report.files = files.length;
      report.missing = new Set(files.map((file) => file.sha)).size;
      for (const [key, value] of Object.entries(report)) stdout.write(`${key}: ${value}\n`);
      return 0;
    }
    db = await openStore(dbPath);
    if (argv.includes('--status')) {
      const report = status(db, root, dbPath);
      for (const [key, value] of Object.entries(report)) stdout.write(`${key}: ${value}\n`);
      return 0;
    }
    const started = Date.now();
    const result = build(db, root, { full: argv.includes('--full') });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    stdout.write(`doc-index: indexed ${result.indexed} of ${result.files} files, `
      + `${result.sections} sections, in ${seconds}s\n`);
    if (argv.includes('--prune')) {
      stdout.write(`doc-index: pruned ${prune(db, root)} files no worktree holds\n`);
    }
    return 0;
  } catch (error) {
    return reportError(error, stderr);
  } finally {
    db?.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
