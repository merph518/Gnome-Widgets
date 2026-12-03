// What the self tests share: a throwaway git repository in a temporary folder, and a
// stand-in for an output stream.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadSqlite } from './store.mjs';

// Runs git in a folder with a fixed author and no user or system configuration, so a test
// behaves the same on any workstation. Returns stdout.
export function git(cwd, ...args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'tester@example.test',
      GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 'tester@example.test',
    },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

// Writes files, given as { path: text }, under root, making folders as needed.
export function writeFiles(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

// Stages everything under root and commits it.
export function commitAll(root, message) {
  git(root, 'add', '--all');
  git(root, 'commit', '--quiet', '--message', message);
}

// A new repository holding files in one commit. Returns { dir, root, dbPath }: dir is the
// temporary folder to remove afterward, root the checkout, dbPath a database path in dir.
export function makeRepo(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doc-index-')));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  git(root, 'init', '--quiet', '--initial-branch', 'main');
  writeFiles(root, files);
  commitAll(root, 'first');
  return { dir, root, dbPath: path.join(dir, 'index.sqlite') };
}

// A stream stand-in that keeps what is written to it in text.
export function sink() {
  const stream = { text: '', write(chunk) { stream.text += chunk; return true; } };
  return stream;
}

// A reason to skip a test that opens a database, on a Node without node:sqlite, or false.
export const NO_SQLITE = await loadSqlite().then(() => false, (error) => error.message);

// test() from node:test, skipped where this Node has no node:sqlite.
export function dbTest(name, fn) {
  return test(name, { skip: NO_SQLITE }, fn);
}
