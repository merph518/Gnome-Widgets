// Self test for the commands as a consuming repository runs them: the unit copied to
// .claude/att-docs/scripts/doc-index/ in a throwaway checkout, run from that checkout
// with the default database path under a temporary cache folder.
//
//   node --test scripts/doc-index/consumer.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NODE_NEEDED } from './store.mjs';
import { NO_SQLITE, commitAll, dbTest, makeRepo } from './fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENDORED = '.claude/att-docs/scripts/doc-index';

const FILES = {
  'docs/guide/setup.md': '# Setup\n\nInstall the tools.\n\n## Petition date\n\n'
    + 'The petition date cannot be later than the removal date.\n',
  'docs/records/R1/REC_7_open-late-save.md': '# Late save\n\nA save after midnight fails.\n',
  'README.md': '# Consumer\n\nA repository that vendors the unit.\n',
  '.claude/doc-index.json': JSON.stringify({ kinds: [
    { prefix: '.claude/', kind: 'skill' },
    { prefix: 'docs/records/', kind: 'record', suite: true, number: '^REC_(\\d+)_',
      statuses: ['open', 'closed'] },
  ] }),
};

// A consuming checkout holding the unit at its vendored path, the way a sync copies it:
// every file of the unit, its tests included.
function makeConsumer(t) {
  const repo = makeRepo(FILES);
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const target = path.join(repo.root, VENDORED);
  fs.mkdirSync(target, { recursive: true });
  for (const name of fs.readdirSync(HERE)) {
    fs.copyFileSync(path.join(HERE, name), path.join(target, name));
  }
  commitAll(repo.root, 'vendor the unit');
  return { ...repo, cache: path.join(repo.dir, 'cache') };
}

function run(script, args, { cwd, cache, nodeArgs = [] }) {
  const env = { ...process.env, XDG_CACHE_HOME: cache };
  delete env.DOC_INDEX_DB;
  delete env.DOC_INDEX_CONFIG;
  return spawnSync(process.execPath, [...nodeArgs, script, ...args],
    { cwd, env, encoding: 'utf8' });
}

dbTest('a build from the vendored path indexes the consumer, then nothing', async (t) => {
  const { root, cache } = makeConsumer(t);
  const build = path.join(root, VENDORED, 'build.mjs');
  // Run from a subfolder: the commands find the checkout's top folder themselves.
  const cwd = path.join(root, 'docs', 'guide');
  const first = run(build, [], { cwd, cache });
  assert.equal(first.status, 0, first.stderr);
  const files = Number(/of (\d+) files/.exec(first.stdout)[1]);
  assert.ok(Number(/indexed (\d+) of/.exec(first.stdout)[1]) > 0, first.stdout);
  const second = run(build, [], { cwd, cache });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`indexed 0 of ${files} files`));
  // The database sits in the consumer's own folder under the cache, and nowhere else.
  const folders = fs.readdirSync(path.join(cache, 'doc-index'));
  assert.equal(folders.length, 1);
  assert.match(folders[0], /^repo-[0-9a-f]{12}$/);
});

dbTest('a search from the vendored path returns line ranges in the consumer', async (t) => {
  const { root, cache } = makeConsumer(t);
  const search = path.join(root, VENDORED, 'search.mjs');
  // Run from a subfolder whose own files do not match: the search covers the checkout.
  const hit = run(search, ['petition later than removal'],
    { cwd: path.join(root, 'docs', 'records'), cache });
  assert.equal(hit.status, 0, hit.stderr);
  assert.match(hit.stdout, /^docs\/guide\/setup\.md:5-7 {2}Setup > Petition date\n/);
  const record = run(search, ['save', '--kind', 'record', '--number', '7', '--json'],
    { cwd: root, cache });
  assert.equal(record.status, 0, record.stderr);
  const [found] = JSON.parse(record.stdout);
  assert.deepEqual([found.path, found.suite, found.number, found.status],
    ['docs/records/R1/REC_7_open-late-save.md', 'R1', 7, 'open']);
  const none = run(search, ['zebra'], { cwd: root, cache });
  assert.equal(none.status, 1);
});

// The flags that start this Node without node:sqlite, to stand in for an older Node: none
// on a Node that lacks it already, and --no-experimental-sqlite on one that has it.
const HIDE_FLAG = ['--no-experimental-sqlite'];
const hidden = (flags) => spawnSync(process.execPath, [...flags, '--input-type=module',
  '-e', "await import('node:sqlite')"], { encoding: 'utf8' }).stderr
  .includes('ERR_UNKNOWN_BUILTIN_MODULE');
const WITHOUT_SQLITE = NO_SQLITE ? [] : HIDE_FLAG;
const canHideSqlite = hidden(WITHOUT_SQLITE);

test('on a Node without node:sqlite both commands exit 2 naming the version needed',
  { skip: canHideSqlite ? false : 'this Node cannot be started without node:sqlite' },
  (t) => {
    const { root, cache } = makeConsumer(t);
    for (const [script, args] of [['build.mjs', []], ['search.mjs', ['petition']]]) {
      const result = run(path.join(root, VENDORED, script), args,
        { cwd: root, cache, nodeArgs: WITHOUT_SQLITE });
      assert.equal(result.status, 2, `${script}: ${result.stderr}`);
      assert.match(result.stderr, new RegExp(`needs Node ${NODE_NEEDED.replace('.', '\\.')}`));
    }
  });
