// Self test for kinds.mjs: the default kinds, a checkout's own kinds file, and the fields
// a path carries.
//
//   node --test scripts/doc-index/kinds.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigError, DEFAULT_KINDS, kindNames, loadKinds, pathMeta } from './kinds.mjs';

const EXAMPLE = new URL('./kinds.example.json', import.meta.url);

function tempRoot(t, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-index-kinds-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (config !== undefined) {
    fs.mkdirSync(path.join(root, '.claude'));
    const text = typeof config === 'string' ? config : JSON.stringify(config);
    fs.writeFileSync(path.join(root, '.claude', 'doc-index.json'), text);
  }
  return root;
}

function exampleKinds(t) {
  return loadKinds(tempRoot(t, fs.readFileSync(EXAMPLE, 'utf8')), {});
}

test('without a kinds file the default kinds apply', (t) => {
  const kinds = loadKinds(tempRoot(t), {});
  assert.equal(kinds, DEFAULT_KINDS);
  assert.deepEqual(kindNames(kinds), ['adr', 'skill', 'other']);
  assert.equal(pathMeta('docs/adr/0001-x.md', kinds).kind, 'adr');
  assert.equal(pathMeta('.claude/skills/a/SKILL.md', kinds).kind, 'skill');
  assert.deepEqual(pathMeta('docs/apps/BCA/x.md', kinds),
    { kind: 'other', suite: null, number: null, status: null });
});

test('the example file gives each path the fields it had before kinds were set', (t) => {
  const kinds = exampleKinds(t);
  assert.deepEqual(kindNames(kinds), ['app', 'sir', 'investigation', 'adr', 'skill', 'other']);
  assert.deepEqual(pathMeta('docs/apps/CONNECTIONS/REM1.2.1-Select.md', kinds),
    { kind: 'app', suite: 'CONNECTIONS', number: null, status: null });
  assert.deepEqual(pathMeta('docs/apps/UPL.md', kinds),
    { kind: 'app', suite: null, number: null, status: null });
  assert.deepEqual(pathMeta('docs/SIRs/BCA/SIR_9154_raised-save-fails.md', kinds),
    { kind: 'sir', suite: 'BCA', number: 9154, status: 'raised' });
  assert.deepEqual(pathMeta('docs/SIRs/DX/invalid-reopen-response.md', kinds),
    { kind: 'sir', suite: 'DX', number: null, status: 'invalid' });
  assert.deepEqual(pathMeta('docs/SIRs/CCA/likely-valid-progress-notes.md', kinds),
    { kind: 'sir', suite: 'CCA', number: null, status: 'likely-valid' });
  assert.deepEqual(pathMeta('docs/SIRs/index.md', kinds),
    { kind: 'sir', suite: null, number: null, status: null });
  assert.equal(pathMeta('docs/investigations/a.md', kinds).kind, 'investigation');
  assert.equal(pathMeta('docs/adr/0001-x.md', kinds).kind, 'adr');
  assert.equal(pathMeta('.claude/skills/doc-watch/SKILL.md', kinds).kind, 'skill');
  assert.equal(pathMeta('scripts/README.md', kinds).kind, 'other');
});

test('the first prefix that matches gives the kind, and two prefixes may share one', (t) => {
  const kinds = loadKinds(tempRoot(t, { kinds: [
    { prefix: '.claude/att-docs/', kind: 'vendored' },
    { prefix: '.claude/', kind: 'skill' },
    { prefix: 'notes/', kind: 'skill' },
  ] }), {});
  assert.equal(pathMeta('.claude/att-docs/README.md', kinds).kind, 'vendored');
  assert.equal(pathMeta('.claude/skills/x.md', kinds).kind, 'skill');
  assert.equal(pathMeta('notes/x.md', kinds).kind, 'skill');
  assert.deepEqual(kindNames(kinds), ['vendored', 'skill', 'other']);
});

test('a suite is the folder right under a prefix of any depth', (t) => {
  const kinds = loadKinds(tempRoot(t, { kinds: [
    { prefix: 'a/b/c/', kind: 'deep', suite: true },
  ] }), {});
  assert.equal(pathMeta('a/b/c/S1/x/y.md', kinds).suite, 'S1');
  assert.equal(pathMeta('a/b/c/y.md', kinds).suite, null);
});

test('a number pattern need not be anchored, and a status needs the dash after it', (t) => {
  const kinds = loadKinds(tempRoot(t, { kinds: [
    { prefix: 'rec/', kind: 'record', number: '#(\\d+)-', statuses: ['open', 'closed'] },
  ] }), {});
  assert.deepEqual(pathMeta('rec/note #42-closed-late.md', kinds),
    { kind: 'record', suite: null, number: 42, status: 'closed' });
  assert.equal(pathMeta('rec/openness.md', kinds).status, null);
  assert.equal(pathMeta('rec/#x-open-a.md', kinds).number, null);
});

test('DOC_INDEX_CONFIG names another file, and that file must exist', (t) => {
  const root = tempRoot(t);
  fs.writeFileSync(path.join(root, 'kinds.json'),
    JSON.stringify({ kinds: [{ prefix: 'x/', kind: 'ex' }] }));
  assert.deepEqual(kindNames(loadKinds(root, { DOC_INDEX_CONFIG: 'kinds.json' })),
    ['ex', 'other']);
  assert.throws(() => loadKinds(root, { DOC_INDEX_CONFIG: 'missing.json' }),
    /missing\.json: cannot be read/);
});

test('a kinds file that cannot be used is refused with the reason', (t) => {
  const refused = (config, reason) => {
    assert.throws(() => loadKinds(tempRoot(t, config), {}),
      (error) => error instanceof ConfigError && reason.test(error.message)
        && error.message.includes('doc-index.json'));
  };
  const one = (entry) => ({ kinds: [entry] });
  refused('{ "kinds": [', /is not JSON/);
  refused({}, /needs a "kinds" list/);
  refused({ kinds: ['x'] }, /kinds\[0\] is not an object/);
  refused(one({ prefix: 'docs', kind: 'a' }), /prefix that ends in \//);
  refused(one({ prefix: 'docs/', kind: 'A b' }), /lower-case letters/);
  refused(one({ prefix: 'docs/', kind: 'other' }), /cannot name the kind "other"/);
  refused(one({ prefix: 'docs/', kind: 'a', suite: 'yes' }), /suite that is not true/);
  refused(one({ prefix: 'docs/', kind: 'a', number: '(' }), /not a regular expression/);
  refused(one({ prefix: 'docs/', kind: 'a', number: '\\d+' }), /other than one capture/);
  refused(one({ prefix: 'docs/', kind: 'a', number: '(\\d)(\\d)' }), /other than one/);
  refused(one({ prefix: 'docs/', kind: 'a', statuses: ['open'] }), /statuses without/);
  refused(one({ prefix: 'docs/', kind: 'a', number: '(\\d+)', statuses: [''] }),
    /not a list of words/);
  refused(one({ prefix: 'docs/', kind: 'a', color: 'red' }), /unknown field "color"/);
});
