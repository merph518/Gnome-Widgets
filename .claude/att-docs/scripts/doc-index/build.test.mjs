// Self test for build.mjs and git.mjs, against a throwaway repository and database.
//
//   node --test scripts/doc-index/build.test.mjs

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, main, prune, status } from './build.mjs';
import { CHUNKER_VERSION } from './chunk.mjs';
import { commitAll, dbTest, git, makeRepo, sink, writeFiles } from './fixture.mjs';
import { NotARepositoryError, commonDir, listMarkdown, readBlobs, repoRoot }
  from './git.mjs';
import { counts, openStore } from './store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QUOTED_NAME = 'docs/apps/CONNECTIONS/B2HB-1.0-–-Extract "Waiver".md';
const FILES = {
  'docs/apps/CONNECTIONS/REM1.2.1-Select-Removal-Petition-Date.md':
    '# REM1.2.1\n\n## Validation\n\nThe petition date cannot be later.\n',
  [QUOTED_NAME]: '# Extract\n\nPost discharge waiver discontinuances.\n',
  'docs/SIRs/BCA/SIR_9154_raised-save-fails.md': '# Save fails\n\nState: raised\n',
  'docs/copy-of-sir.md': '# Save fails\n\nState: raised\n',
  'README.md': 'No headings here.\n',
  'notes.txt': '# not markdown\n',
};

async function setUp(t, files = FILES) {
  const repo = makeRepo(files);
  const db = await openStore(repo.dbPath);
  t.after(() => {
    db.close();
    fs.rmSync(repo.dir, { recursive: true, force: true });
  });
  return { ...repo, db };
}

function runBuild(root, dbPath, ...args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'build.mjs'), ...args], {
      cwd: root, env: { ...process.env, DOC_INDEX_DB: dbPath },
    });
    let out = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { out += data; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

dbTest('the listing holds every tracked Markdown file, a quoted name included', async (t) => {
  const { root } = await setUp(t);
  const paths = listMarkdown(root).map((file) => file.path).sort();
  assert.deepEqual(paths, Object.keys(FILES).filter((name) => name.endsWith('.md')).sort());
});

dbTest('blob content is read back byte for byte', async (t) => {
  const { root } = await setUp(t);
  const files = listMarkdown(root);
  const contents = readBlobs(root, files.map((file) => file.sha));
  for (const file of files) {
    assert.equal(contents.get(file.sha).toString('utf8'), FILES[file.path]);
  }
});

dbTest('a first build indexes every file once and a second build nothing', async (t) => {
  const { root, db } = await setUp(t);
  const first = build(db, root);
  // Five tracked Markdown files, two of them with the same content.
  assert.deepEqual({ files: first.files, indexed: first.indexed }, { files: 5, indexed: 4 });
  assert.equal(counts(db).blobs, 4);
  assert.equal(first.sections, counts(db).sections);
  assert.deepEqual(build(db, root), { files: 5, indexed: 0, sections: 0 });
});

dbTest('after one file changes, the build indexes that one blob', async (t) => {
  const { root, db } = await setUp(t);
  build(db, root);
  writeFiles(root, { 'README.md': '# Readme\n\nNow with a heading.\n' });
  commitAll(root, 'second');
  const result = build(db, root);
  assert.deepEqual({ indexed: result.indexed, sections: result.sections },
    { indexed: 1, sections: 1 });
  // The old content stays until a prune, since another worktree may still hold it.
  assert.equal(counts(db).blobs, 5);
});

dbTest('a staged but uncommitted change is indexed, an unstaged one is not', async (t) => {
  const { root, db } = await setUp(t);
  build(db, root);
  writeFiles(root, { 'README.md': 'Unstaged text.\n' });
  assert.equal(build(db, root).indexed, 0);
  git(root, 'add', 'README.md');
  assert.equal(build(db, root).indexed, 1);
});

dbTest('full writes everything again', async (t) => {
  const { root, db } = await setUp(t);
  build(db, root);
  const again = build(db, root, { full: true });
  assert.equal(again.indexed, 4);
  assert.equal(counts(db).blobs, 4);
});

dbTest('content split by another chunker version is indexed again', async (t) => {
  const { root, db } = await setUp(t);
  build(db, root);
  db.prepare('UPDATE blob SET chunker_version = ? WHERE sha IN (SELECT sha FROM blob LIMIT 2)')
    .run(CHUNKER_VERSION + 1);
  const before = counts(db).sections;
  assert.equal(build(db, root).indexed, 2);
  assert.equal(counts(db).sections, before);
});

dbTest('prune drops content no worktree holds and keeps what another one holds', async (t) => {
  const { dir, root, db } = await setUp(t);
  const other = path.join(dir, 'other');
  git(root, 'worktree', 'add', '--quiet', '-b', 'old', other, 'HEAD');
  writeFiles(root, {
    'README.md': '# Readme\n\nSecond text.\n',
    [QUOTED_NAME]: '# Extract\n\nChanged.\n',
  });
  commitAll(root, 'second');
  build(db, root);
  build(db, other);
  assert.equal(counts(db).blobs, 6);
  assert.equal(prune(db, root), 0);
  git(root, 'worktree', 'remove', '--force', other);
  assert.equal(prune(db, root), 2);
  assert.equal(counts(db).blobs, 4);
});

dbTest('every worktree of a repository shares its git folder, and so its database', async (t) => {
  const { dir, root } = await setUp(t);
  const other = path.join(dir, 'other');
  git(root, 'worktree', 'add', '--quiet', '-b', 'side', other, 'HEAD');
  assert.equal(commonDir(root), path.join(root, '.git'));
  assert.equal(commonDir(other), commonDir(root));
  assert.equal(commonDir(path.join(root, 'docs')), commonDir(root));
});

dbTest('status reports what is missing and writes nothing', async (t) => {
  const { root, db, dbPath } = await setUp(t);
  const report = status(db, root, dbPath);
  assert.deepEqual({ files: report.files, missing: report.missing, blobs: report.blobs },
    { files: 5, missing: 4, blobs: 0 });
  assert.equal(counts(db).blobs, 0);
});

dbTest('--status on a workstation with no index creates no file', async (t) => {
  const repo = makeRepo(FILES);
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const out = sink();
  const code = await main(['--status'],
    { cwd: repo.root, env: { DOC_INDEX_DB: repo.dbPath }, stdout: out, stderr: sink() });
  assert.equal(code, 0);
  assert.match(out.text, /blobs: 0\n/);
  assert.match(out.text, /files: 5\nmissing: 4\n/);
  assert.equal(fs.existsSync(repo.dbPath), false);
});

dbTest('four builds started together on a workstation with no index all finish', async (t) => {
  const files = {};
  for (let i = 0; i < 40; i += 1) files[`docs/apps/BCA/doc-${i}.md`] = `# Doc ${i}\n\nText.\n`;
  const repo = makeRepo(files);
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const runs = await Promise.all([1, 2, 3, 4].map(() => runBuild(repo.root, repo.dbPath)));
  for (const run of runs) assert.equal(run.code, 0, run.out);
  const total = runs.reduce((sum, run) => sum + Number(/indexed (\d+) of/.exec(run.out)[1]), 0);
  assert.equal(total, 40);
});

dbTest('a file in a merge conflict is indexed by this branch\'s side', async (t) => {
  const { root, db } = await setUp(t);
  git(root, 'checkout', '--quiet', '-b', 'theirs');
  writeFiles(root, { 'README.md': 'Their conflicting text.\n' });
  commitAll(root, 'theirs');
  git(root, 'checkout', '--quiet', 'main');
  writeFiles(root, { 'README.md': 'Our conflicting text.\n' });
  commitAll(root, 'ours');
  assert.throws(() => git(root, 'merge', '--quiet', 'theirs'));
  const listed = listMarkdown(root).filter((file) => file.path === 'README.md');
  assert.equal(listed.length, 1);
  assert.equal(readBlobs(root, [listed[0].sha]).get(listed[0].sha).toString('utf8'),
    'Our conflicting text.\n');
  assert.equal(build(db, root).files, 5);
});

dbTest('two builds started together both finish and index each file once', async (t) => {
  const files = {};
  for (let i = 0; i < 300; i += 1) {
    files[`docs/apps/BCA/doc-${i}.md`] = `# Doc ${i}\n\n## Part\n\nText of document ${i}.\n`;
  }
  const { root, db, dbPath } = await setUp(t, files);
  const [one, two] = await Promise.all([runBuild(root, dbPath), runBuild(root, dbPath)]);
  assert.equal(one.code, 0, one.out);
  assert.equal(two.code, 0, two.out);
  const indexed = [one, two].map((run) => Number(/indexed (\d+) of/.exec(run.out)[1]));
  assert.equal(indexed[0] + indexed[1], 300);
  assert.deepEqual(counts(db), { blobs: 300, sections: 600, terms: counts(db).terms });
  const doubled = db.prepare(`SELECT count(*) AS n FROM (SELECT blob_sha, ordinal
    FROM section GROUP BY blob_sha, ordinal HAVING count(*) > 1)`).get();
  assert.equal(Number(doubled.n), 0);
});

dbTest('the command prints its count, and --status and --prune run', async (t) => {
  const { root, dbPath } = await setUp(t);
  const io = { cwd: root, env: { DOC_INDEX_DB: dbPath } };
  const first = sink();
  assert.equal(await main([], { ...io, stdout: first, stderr: sink() }), 0);
  assert.match(first.text, /indexed 4 of 5 files, \d+ sections, in /);
  const report = sink();
  assert.equal(await main(['--status'], { ...io, stdout: report, stderr: sink() }), 0);
  assert.match(report.text, /blobs: 4\n/);
  assert.match(report.text, /missing: 0\n/);
  const pruned = sink();
  assert.equal(await main(['--prune'], { ...io, stdout: pruned, stderr: sink() }), 0);
  assert.match(pruned.text, /pruned 0 files/);
});

dbTest('an unknown argument and a folder outside a checkout exit 2', async (t) => {
  const { dir, root, dbPath } = await setUp(t);
  const env = { DOC_INDEX_DB: dbPath };
  const bad = sink();
  assert.equal(await main(['--nope'], { cwd: root, env, stdout: sink(), stderr: bad }), 2);
  assert.match(bad.text, /unknown argument --nope/);
  const outside = sink();
  assert.equal(await main([], { cwd: dir, env, stdout: sink(), stderr: outside }), 2);
  assert.match(outside.text, /runs inside a git checkout/);
  assert.throws(() => repoRoot(dir), NotARepositoryError);
});

dbTest('a kinds file that cannot be used stops the build with exit 2', async (t) => {
  const { root, dbPath } = await setUp(t);
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'doc-index.json'), '{ "kinds": {} }');
  const err = sink();
  assert.equal(await main([], { cwd: root, env: { DOC_INDEX_DB: dbPath }, stdout: sink(),
    stderr: err }), 2);
  assert.match(err.text, /doc-index\.json: needs a "kinds" list/);
});
