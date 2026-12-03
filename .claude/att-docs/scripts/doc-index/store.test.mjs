// Self test for store.mjs, against a database file in a temporary folder.
//
//   node --test scripts/doc-index/store.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { CHUNKER_VERSION, chunk } from './chunk.mjs';
import { dbTest } from './fixture.mjs';
import { NODE_NEEDED, SCHEMA_VERSION, UnsupportedNodeError, counts, defaultDbPath,
  deleteBlobs, inTransaction, insertBlob, openStore, rebuildTerms, wordsOf }
  from './store.mjs';

const STORE_URL = new URL('./store.mjs', import.meta.url).href;

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-index-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'nested', 'index.sqlite');
}

const TEXT = '# Removal\n\nThe petition date is required.\n\n## Edits\n\nnm_person_full\n';

function matches(db, table, query) {
  return db.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`).all(query).length;
}

dbTest('a new file gets its folder, its tables and its version', async (t) => {
  const dbPath = tempDb(t);
  const db = await openStore(dbPath);
  t.after(() => db.close());
  assert.ok(fs.existsSync(dbPath));
  assert.deepEqual(counts(db), { blobs: 0, sections: 0, terms: 0 });
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  assert.equal(Number(row.value), SCHEMA_VERSION);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
});

dbTest('a blob is stored once, with its sections in both text indexes', async (t) => {
  const db = await openStore(tempDb(t));
  t.after(() => db.close());
  const written = inTransaction(db, () => insertBlob(db, 'aaa', TEXT.length, 1, chunk(TEXT)));
  assert.equal(written, 2);
  const again = inTransaction(db, () => insertBlob(db, 'aaa', TEXT.length, 1, chunk(TEXT)));
  assert.equal(again, null);
  assert.equal(counts(db).sections, 2);
  assert.equal(matches(db, 'section_fts', '"petitions"'), 1);
  assert.equal(matches(db, 'section_tri', '"person_fu"'), 1);
  assert.ok(db.prepare("SELECT 1 AS found FROM term WHERE word = 'petition'").get());
});

dbTest('provenance fields land on the blob row', async (t) => {
  const db = await openStore(tempDb(t));
  t.after(() => db.close());
  const text = '# T\n\n**Document provenance**\n\n- Source: `a.docx`\n- Version: 2.1\n\nx\n';
  inTransaction(db, () => insertBlob(db, 'bbb', text.length, 1, chunk(text)));
  const row = db.prepare('SELECT source, version, revised FROM blob').get();
  assert.deepEqual({ ...row }, { source: '`a.docx`', version: '2.1', revised: null });
});

dbTest('deleting a blob removes its sections from both text indexes', async (t) => {
  const db = await openStore(tempDb(t));
  t.after(() => db.close());
  inTransaction(db, () => insertBlob(db, 'aaa', TEXT.length, 1, chunk(TEXT)));
  assert.equal(inTransaction(db, () => deleteBlobs(db, ['aaa', 'missing'])), 1);
  assert.equal(counts(db).sections, 0);
  assert.equal(matches(db, 'section_fts', '"petition"'), 0);
  assert.equal(matches(db, 'section_tri', '"person_fu"'), 0);
});

dbTest('a file written under another schema version is emptied on open', async (t) => {
  const dbPath = tempDb(t);
  const first = await openStore(dbPath);
  inTransaction(first, () => insertBlob(first, 'aaa', TEXT.length, 1, chunk(TEXT)));
  first.prepare("UPDATE meta SET value = '0' WHERE key = 'schema_version'").run();
  first.close();
  const second = await openStore(dbPath);
  t.after(() => second.close());
  assert.deepEqual(counts(second), { blobs: 0, sections: 0, terms: 0 });
});

dbTest('a failed transaction leaves nothing behind', async (t) => {
  const db = await openStore(tempDb(t));
  t.after(() => db.close());
  assert.throws(() => inTransaction(db, () => {
    insertBlob(db, 'aaa', TEXT.length, 1, chunk(TEXT));
    throw new Error('stop');
  }), /stop/);
  assert.equal(counts(db).blobs, 0);
});

test('the database path comes from DOC_INDEX_DB, then the repository\'s cache folder', () => {
  assert.equal(defaultDbPath({ DOC_INDEX_DB: '/tmp/x/i.sqlite' }, '/r/.git'),
    '/tmp/x/i.sqlite');
  const name = `index-s${SCHEMA_VERSION}-c${CHUNKER_VERSION}.sqlite`;
  const shop = defaultDbPath({ XDG_CACHE_HOME: '/c' }, '/home/u/Code/shop/.git');
  assert.match(shop, new RegExp(`^/c/doc-index/shop-[0-9a-f]{12}/${name}$`));
  assert.ok(defaultDbPath({}, '/home/u/Code/shop/.git')
    .endsWith(shop.slice('/c'.length)));
  // Two repositories with the same folder name still get their own files.
  const other = defaultDbPath({ XDG_CACHE_HOME: '/c' }, '/home/u/Other/shop/.git');
  assert.notEqual(other, shop);
  assert.match(other, /\/c\/doc-index\/shop-/);
  // A bare repository is named for its own folder, and odd characters are replaced.
  assert.match(defaultDbPath({ XDG_CACHE_HOME: '/c' }, '/srv/my repo.git'),
    /\/c\/doc-index\/my_repo\.git-[0-9a-f]{12}\//);
});

dbTest('eight sessions opening a new file at the same moment all succeed', async (t) => {
  const dbPath = tempDb(t);
  const script = `import { openStore } from ${JSON.stringify(STORE_URL)};
    const db = await openStore(process.argv[2]); db.close();`;
  for (let round = 0; round < 5; round += 1) {
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    const runs = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, '--',
        dbPath]);
      let err = '';
      child.stderr.on('data', (data) => { err += data; });
      child.on('close', (code) => resolve({ code, err }));
    })));
    for (const run of runs) assert.equal(run.code, 0, run.err);
  }
});

dbTest('the term table is written again from the sections that remain', async (t) => {
  const db = await openStore(tempDb(t));
  t.after(() => db.close());
  inTransaction(db, () => {
    insertBlob(db, 'aaa', TEXT.length, 1, chunk(TEXT));
    insertBlob(db, 'bbb', 20, 1, chunk('# Other\n\nA misspeling here.\n'));
    deleteBlobs(db, ['bbb']);
    rebuildTerms(db);
  });
  const has = (word) => Boolean(db.prepare('SELECT 1 AS f FROM term WHERE word = ?').get(word));
  assert.equal(has('misspeling'), false);
  assert.equal(has('petition'), true);
});

test('the term table keeps words of four characters or more', () => {
  assert.deepEqual(wordsOf('The FAD date, nm_person_full v2 x9y8z7'),
    ['date', 'person', 'full', 'x9y8z7']);
});

test('the error for a Node without node:sqlite names the version needed', () => {
  const error = new UnsupportedNodeError('v20.19.0');
  assert.match(error.message, new RegExp(`Node ${NODE_NEEDED.replace('.', '\\.')} or later`));
  assert.match(error.message, /v20\.19\.0/);
});
