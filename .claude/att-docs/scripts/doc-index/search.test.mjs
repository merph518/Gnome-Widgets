// Self test for search.mjs, against a throwaway repository and database.
//
//   node --test scripts/doc-index/search.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { build } from './build.mjs';
import { commitAll, dbTest, git, makeRepo, sink, writeFiles } from './fixture.mjs';
import { EXIT_FAILED, editDistance, formatHit, looksLikeIdentifier, main, meaningfulWords,
  parseArgs, queryWords, search } from './search.mjs';
import { openStore } from './store.mjs';

// The fixture repository sets its kinds with the example file, which gives the app and
// SIR kinds with their suites, numbers and statuses.
const EXAMPLE_KINDS = fs.readFileSync(new URL('./kinds.example.json', import.meta.url),
  'utf8');

const REM = 'docs/apps/CONNECTIONS/REM1.2.1-Select-Removal-Petition-Date.md';
const FILES = {
  [REM]: [
    '# REM1.2.1 Select Removal Petition Date',
    '',
    '<a id="page-1"></a>*Page 1*',
    '',
    'The caseworker selects a legal track.',
    '',
    '## Validation',
    '',
    '<a id="page-3"></a>*Page 3*',
    '',
    'The petition date cannot be later than the removal date.',
    'The grid shows nm_person_full for each child.',
    '',
  ].join('\n'),
  'docs/apps/BCA/BCA-2.0-Clearance.md':
    '# BCA 2.0 Clearance\n\n## Submission\n\nA clearance request is submitted by the agency.\n',
  'docs/SIRs/BCA/SIR_9154_raised-clearance-save-fails.md':
    '# Clearance save fails\n\nState: raised\n\n## Summary\n\nSaving a clearance fails.\n',
  'docs/SIRs/BCA/SIR_9200_migrated-clearance-print.md':
    '# Clearance print\n\nState: migrated\n\n## Summary\n\nPrinting a clearance is blank.\n',
  'docs/SIRs/CONNECTIONS/possible-petition-date-accepts-future.md':
    '# Petition date accepts a future date\n\n## Summary\n\nThe petition date field.\n',
  'docs/investigations/clearance-timeouts.md':
    '# Clearance timeouts\n\nThe clearance page times out under load.\n',
  '.claude/doc-index.json': EXAMPLE_KINDS,
};

async function setUp(t) {
  const repo = makeRepo(FILES);
  const db = await openStore(repo.dbPath);
  build(db, repo.root);
  t.after(() => {
    db.close();
    fs.rmSync(repo.dir, { recursive: true, force: true });
  });
  return { ...repo, db };
}

const paths = (result) => result.hits.map((hit) => hit.path);

dbTest('a hit is a path and a line range that opens on the matching section', async (t) => {
  const { root, db } = await setUp(t);
  const { via, hits } = search(db, root, 'petition later than removal');
  assert.equal(via, 'words');
  const hit = hits[0];
  assert.deepEqual([hit.path, hit.lineStart, hit.lineEnd], [REM, 7, 12]);
  assert.equal(hit.heading, 'REM1.2.1 Select Removal Petition Date > Validation');
  assert.equal(hit.page, 3);
  const lines = fs.readFileSync(path.join(root, hit.path), 'utf8').split('\n');
  assert.equal(lines[hit.lineStart - 1], '## Validation');
  assert.match(lines.slice(hit.lineStart - 1, hit.lineEnd).join('\n'), /cannot be later/);
  assert.match(hit.snippet, /petition date cannot be later/);
});

dbTest('words are stemmed, and a heading match ranks above a text match', async (t) => {
  const { root, db } = await setUp(t);
  assert.deepEqual(paths(search(db, root, 'submitting clearances')),
    ['docs/apps/BCA/BCA-2.0-Clearance.md']);
  const ranked = search(db, root, 'timeouts');
  assert.equal(ranked.hits[0].path, 'docs/investigations/clearance-timeouts.md');
});

dbTest('another worktree on another commit gets its own paths and lines', async (t) => {
  const { dir, root, db } = await setUp(t);
  const other = path.join(dir, 'other');
  git(root, 'worktree', 'add', '--quiet', '-b', 'old', other, 'HEAD');
  const moved = 'docs/apps/CONNECTIONS/REM-renamed.md';
  fs.rmSync(path.join(root, REM));
  writeFiles(root, { [moved]: `# Added line\n\n${FILES[REM]}` });
  commitAll(root, 'second');
  build(db, root);
  const here = search(db, root, 'petition later than removal').hits[0];
  const there = search(db, other, 'petition later than removal').hits[0];
  assert.deepEqual([here.path, here.lineStart, here.lineEnd], [moved, 9, 14]);
  assert.deepEqual([there.path, there.lineStart, there.lineEnd], [REM, 7, 12]);
});

dbTest('the suite, kind, status, number and path filters each narrow the result', async (t) => {
  const { root, db } = await setUp(t);
  assert.equal(search(db, root, 'clearance').hits.length, 7);
  const sirs = search(db, root, 'clearance', { kind: 'sir' });
  assert.ok(sirs.hits.length > 0 && sirs.hits.every((hit) => hit.kind === 'sir'));
  const suite = search(db, root, 'petition', { suite: 'connections' });
  assert.ok(suite.hits.length > 0 && suite.hits.every((hit) => hit.suite === 'CONNECTIONS'));
  assert.deepEqual([...new Set(paths(search(db, root, 'clearance', { status: 'migrated' })))],
    ['docs/SIRs/BCA/SIR_9200_migrated-clearance-print.md']);
  assert.deepEqual([...new Set(paths(search(db, root, 'clearance', { number: 9154 })))],
    ['docs/SIRs/BCA/SIR_9154_raised-clearance-save-fails.md']);
  assert.deepEqual([...new Set(paths(search(db, root, 'clearance',
    { path: 'docs/investigations/*' })))], ['docs/investigations/clearance-timeouts.md']);
  assert.deepEqual(search(db, root, 'petition', { suite: 'BCA' }), { via: null, hits: [] });
});

dbTest('without a kinds file the default kinds apply', async (t) => {
  const { root, db } = await setUp(t);
  fs.rmSync(path.join(root, '.claude', 'doc-index.json'));
  const hit = search(db, root, 'clearance print').hits[0];
  assert.deepEqual([hit.kind, hit.suite, hit.number, hit.status],
    ['other', null, null, null]);
  const err = sink();
  assert.equal(await main(['clearance', '--kind', 'sir'],
    { cwd: root, env: { DOC_INDEX_DB: path.join(root, '..', 'x.sqlite') },
      stdout: sink(), stderr: err }), 2);
  assert.match(err.text, /--kind is one of adr, skill, other/);
});

dbTest('a kinds file that cannot be used exits 2 and names the file', async (t) => {
  const { root, dbPath } = await setUp(t);
  fs.writeFileSync(path.join(root, '.claude', 'doc-index.json'), '{ "kinds": [');
  const err = sink();
  assert.equal(await main(['clearance'],
    { cwd: root, env: { DOC_INDEX_DB: dbPath }, stdout: sink(), stderr: err }), 2);
  assert.match(err.text, /doc-index\.json: is not JSON/);
});

dbTest('the limit caps the hits', async (t) => {
  const { root, db } = await setUp(t);
  assert.equal(search(db, root, 'clearance', { limit: 3 }).hits.length, 3);
});

dbTest('part of an identifier finds its section through the trigram index', async (t) => {
  const { root, db } = await setUp(t);
  const partial = search(db, root, 'person_fu');
  assert.equal(partial.via, 'substring');
  assert.deepEqual([partial.hits[0].path, partial.hits[0].lineStart], [REM, 7]);
  // A query that reads as an identifier goes to the substring search first.
  assert.equal(search(db, root, 'REM1.2').via, 'substring');
  assert.equal(search(db, root, 'learanc').via, 'substring');
});

dbTest('a word with one wrong letter finds its section', async (t) => {
  const { root, db } = await setUp(t);
  for (const typo of ['petitoin date later', 'pedition later', 'clearence timeouts']) {
    const result = search(db, root, typo);
    assert.equal(result.via, 'spelling', typo);
    assert.ok(result.hits.length > 0, typo);
  }
  assert.equal(search(db, root, 'petitoin date later').hits[0].path, REM);
});

dbTest('when no section holds every word, sections holding any of them answer', async (t) => {
  const { root, db } = await setUp(t);
  const result = search(db, root, 'petition clearance');
  assert.equal(result.via, 'any-word');
  assert.ok(result.hits.length > 1);
});

dbTest('a hit in a file with uncommitted edits is marked', async (t) => {
  const { root, db } = await setUp(t);
  fs.appendFileSync(path.join(root, REM), '\nAn unsaved line.\n');
  const result = search(db, root, 'petition');
  for (const hit of result.hits) assert.equal(hit.edited, hit.path === REM, hit.path);
  assert.match(formatHit(result.hits.find((hit) => hit.edited)), /edited since staged/);
});

dbTest('a query holding FTS5 syntax characters is searched as plain text', async (t) => {
  const { root, db } = await setUp(t);
  for (const query of ['"petition', 'petition -date', 'date: petition*', '(petition AND',
    'NEAR(petition date)', '""', '* - :']) {
    assert.doesNotThrow(() => search(db, root, query), query);
  }
  assert.equal(search(db, root, '"petition').hits[0].suite, 'CONNECTIONS');
  assert.deepEqual(search(db, root, '* - :'), { via: null, hits: [] });
});

dbTest('the command prints hits and exits 0, or exits 1 with none', async (t) => {
  const { root, dbPath } = await setUp(t);
  const io = { cwd: root, env: { DOC_INDEX_DB: dbPath } };
  const out = sink();
  assert.equal(await main(['petition', 'later'], { ...io, stdout: out, stderr: sink() }), 0);
  assert.equal(out.text.split('\n')[0],
    `${REM}:7-12  REM1.2.1 Select Removal Petition Date > Validation  p.3`);
  assert.match(out.text.split('\n')[1], /^ {2}.*petition date cannot be later/);
  const none = sink();
  const err = sink();
  assert.equal(await main(['zzqqxxkk'], { ...io, stdout: none, stderr: err }), 1);
  assert.equal(none.text, '');
  assert.match(err.text, /no section matches/);
});

dbTest('the command brings the index up to date before it searches', async (t) => {
  const { root, dbPath } = await setUp(t);
  writeFiles(root, { 'docs/apps/BCA/new.md': '# New\n\nA brand new fingerprinting rule.\n' });
  commitAll(root, 'second');
  const out = sink();
  const err = sink();
  const io = { cwd: root, env: { DOC_INDEX_DB: dbPath }, stdout: out, stderr: err };
  assert.equal(await main(['fingerprinting'], io), 0);
  assert.match(out.text, /^docs\/apps\/BCA\/new\.md:1-3 {2}New\n/);
  assert.match(err.text, /indexed 1 changed files first/);
});

dbTest('--json prints the hits as an array with the search that answered', async (t) => {
  const { root, dbPath } = await setUp(t);
  const out = sink();
  const code = await main(['clearance', '--json', '--kind=sir', '--limit', '2'],
    { cwd: root, env: { DOC_INDEX_DB: dbPath }, stdout: out, stderr: sink() });
  assert.equal(code, 0);
  const hits = JSON.parse(out.text);
  assert.equal(hits.length, 2);
  assert.deepEqual(Object.keys(hits[0]).sort(), ['edited', 'heading', 'kind', 'lineEnd',
    'lineStart', 'number', 'page', 'path', 'score', 'snippet', 'status', 'suite', 'via']);
  assert.equal(hits[0].via, 'words');
  assert.equal(hits[0].kind, 'sir');
  assert.equal(typeof hits[0].number, 'number');
});

dbTest('bad arguments are named and exit 2', async (t) => {
  const { root, dbPath } = await setUp(t);
  assert.deepEqual(parseArgs(['a', 'b', '--suite', 'BCA', '--limit=5', '--json']),
    { query: 'a b', options: { suite: 'BCA', limit: 5 }, json: true });
  assert.match(parseArgs([]).error, /a query is needed/);
  assert.match(parseArgs(['x', '--nope', '1']).error, /unknown option --nope/);
  assert.match(parseArgs(['x', '--suite']).error, /--suite needs a value/);
  assert.match(parseArgs(['x', '--limit', '0']).error, /--limit takes a whole number/);
  assert.match(parseArgs(['x', '--sir', 'abc']).error, /--number takes a whole number/);
  assert.deepEqual(parseArgs(['x', '--sir', '12']).options, { number: 12 });
  assert.deepEqual(parseArgs(['x', '--sir', '12', '--number=13']).options, { number: 13 });
  assert.match(parseArgs(['x', '--suite', '--json']).error, /--suite needs a value/);
  assert.match(parseArgs(['x', '--limit', '99999999999999999999']).error,
    /--limit takes a whole number from 1 to 1000/);
  assert.match(parseArgs(['x', '--sir', '99999999999999999999']).error, /--number takes/);
  assert.deepEqual(parseArgs(['--json', '--', '--status', 'flag']),
    { query: '--status flag', options: {}, json: true });
  const err = sink();
  const code = await main(['x', '--kind', 'doc'],
    { cwd: root, env: { DOC_INDEX_DB: dbPath }, stdout: sink(), stderr: err });
  assert.equal(code, 2);
  assert.match(err.text, /--kind is one of app, sir, investigation, adr, skill, other/);
  assert.match(err.text, /usage: search\.mjs/);
});

dbTest('common words are left out of a question unless it holds nothing else', async (t) => {
  const { root, db } = await setUp(t);
  assert.deepEqual(meaningfulWords('Who can submit a clearance?'), ['submit', 'clearance']);
  assert.deepEqual(meaningfulWords('who is it'), ['who', 'is', 'it']);
  const asked = search(db, root, 'who can submit a clearance');
  assert.equal(asked.via, 'words');
  assert.equal(asked.hits[0].path, 'docs/apps/BCA/BCA-2.0-Clearance.md');
});

dbTest('the same content at two paths is a hit for each path', async (t) => {
  const { root, db } = await setUp(t);
  const original = 'docs/investigations/clearance-timeouts.md';
  writeFiles(root, { 'docs/investigations/copy.md': FILES[original] });
  commitAll(root, 'copy');
  assert.equal(build(db, root).indexed, 0);
  assert.deepEqual(paths(search(db, root, 'timeouts')).sort(),
    ['docs/investigations/clearance-timeouts.md', 'docs/investigations/copy.md']);
});

dbTest('outside a checkout the command exits 2, and a failure exits 3, not 1', async (t) => {
  const { dir, root } = await setUp(t);
  const outside = sink();
  assert.equal(await main(['petition'], { cwd: dir, env: { DOC_INDEX_DB: `${dir}/x.sqlite` },
    stdout: sink(), stderr: outside }), 2);
  assert.match(outside.text, /runs inside a git checkout/);
  // A folder where the database file should be makes the open fail.
  const failed = sink();
  assert.equal(await main(['petition'], { cwd: root, env: { DOC_INDEX_DB: dir },
    stdout: sink(), stderr: failed }), EXIT_FAILED);
  assert.equal(EXIT_FAILED, 3);
  assert.match(failed.text, /^doc-index: /);
});

test('query helpers', () => {
  assert.deepEqual(queryWords('Petition-Date: "REM1.2"'), ['petition', 'date', 'rem1', '2']);
  assert.equal(looksLikeIdentifier('nm_person_full'), true);
  assert.equal(looksLikeIdentifier('REM1.2'), true);
  assert.equal(looksLikeIdentifier('personFull'), true);
  assert.equal(looksLikeIdentifier('petition'), false);
  assert.equal(looksLikeIdentifier('petition date 2'), false);
  assert.equal(editDistance('petition', 'petition', 2), 0);
  assert.equal(editDistance('petitoin', 'petition', 2), 1);
  assert.equal(editDistance('pedition', 'petition', 2), 1);
  assert.equal(editDistance('petitin', 'petition', 2), 1);
  assert.equal(editDistance('removal', 'petition', 2), 3);
  assert.equal(editDistance('ab', 'abcdef', 2), 3);
});
