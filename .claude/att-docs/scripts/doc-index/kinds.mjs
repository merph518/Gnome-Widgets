// The kinds of document a path names, and the fields a path carries.
//
// A checkout sets its own kinds in .claude/doc-index.json at its top folder. Without that
// file the default kinds apply. DOC_INDEX_CONFIG names another file.
//
//   {
//     "kinds": [
//       { "prefix": "docs/apps/", "kind": "app", "suite": true },
//       { "prefix": "docs/records/", "kind": "record", "suite": true,
//         "number": "^REC_(\\d+)_", "statuses": ["open", "closed"] }
//     ]
//   }
//
//   prefix     where the kind's paths start, ending in /. The first prefix that matches
//              a path gives its kind, so a longer prefix goes before a shorter one.
//   kind       the name --kind takes. "other" is the kind of every path no prefix
//              matches, and cannot be set.
//   suite      true when the folder right under the prefix names a suite, read by
//              --suite. A file directly under the prefix has no suite.
//   number     a regular expression with one capture group, matched against the file
//              name. The group is the number --number reads.
//   statuses   words a file name can open with, followed by a dash, read by --status.
//              The words are read after the part of the name number matched, so a
//              status needs number.

import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_FILE = '.claude/doc-index.json';
export const OTHER = 'other';

export const DEFAULT_KINDS = Object.freeze([
  { prefix: 'docs/adr/', kind: 'adr', suite: false, number: null, statuses: [] },
  { prefix: '.claude/', kind: 'skill', suite: false, number: null, statuses: [] },
]);

const FIELDS = ['prefix', 'kind', 'suite', 'number', 'statuses'];

// Thrown when the kinds file cannot be read or holds a kind that cannot be used. The
// commands turn it into exit 2.
export class ConfigError extends Error {
  constructor(file, problem) {
    super(`${file}: ${problem}`);
    this.name = 'ConfigError';
  }
}

function checkedKind(file, entry, at) {
  const where = `kinds[${at}]`;
  const fail = (problem) => { throw new ConfigError(file, `${where} ${problem}`); };
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    fail('is not an object');
  }
  const unknown = Object.keys(entry).find((key) => !FIELDS.includes(key));
  if (unknown) fail(`has an unknown field "${unknown}"`);
  const { prefix, kind, suite = false, number = null, statuses = [] } = entry;
  if (typeof prefix !== 'string' || prefix === '' || !prefix.endsWith('/')) {
    fail('needs a prefix that ends in /');
  }
  if (typeof kind !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(kind)) {
    fail('needs a kind of lower-case letters, digits, dashes and underscores');
  }
  if (kind === OTHER) fail(`cannot name the kind "${OTHER}", which is every unmatched path`);
  if (typeof suite !== 'boolean') fail('has a suite that is not true or false');
  let pattern = null;
  if (number !== null) {
    if (typeof number !== 'string') fail('has a number that is not a string');
    try {
      pattern = new RegExp(number);
    } catch (error) {
      fail(`has a number that is not a regular expression: ${error.message}`);
    }
    if (new RegExp(`${number}|`).exec('').length !== 2) {
      fail('has a number with other than one capture group');
    }
  }
  if (!Array.isArray(statuses) || statuses.some((word) => typeof word !== 'string'
    || word === '')) {
    fail('has statuses that are not a list of words');
  }
  if (statuses.length > 0 && pattern === null) fail('has statuses without a number');
  return { prefix, kind, suite, number: pattern, statuses: [...statuses] };
}

// The kinds for the checkout at root: the ones its config file sets, or the defaults
// when it has none.
export function loadKinds(root, env = process.env) {
  const file = env.DOC_INDEX_CONFIG ? path.resolve(root, env.DOC_INDEX_CONFIG)
    : path.join(root, CONFIG_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && !env.DOC_INDEX_CONFIG) return DEFAULT_KINDS;
    throw new ConfigError(file, `cannot be read: ${error.message}`);
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(file, `is not JSON: ${error.message}`);
  }
  if (!Array.isArray(config?.kinds)) throw new ConfigError(file, 'needs a "kinds" list');
  return config.kinds.map((entry, at) => checkedKind(file, entry, at));
}

// The names --kind accepts for these kinds, in file order, with "other" last.
export function kindNames(kinds) {
  return [...new Set(kinds.map((entry) => entry.kind)), OTHER];
}

// The fields a path carries: the kind of document, its suite folder, and the number and
// status word its file name opens with. These are read from the path at query time,
// because a file can be renamed while its content stays the same.
export function pathMeta(filePath, kinds = DEFAULT_KINDS) {
  const entry = kinds.find(({ prefix }) => filePath.startsWith(prefix));
  const meta = { kind: entry?.kind ?? OTHER, suite: null, number: null, status: null };
  if (!entry) return meta;
  const rest = filePath.slice(entry.prefix.length).split('/');
  if (entry.suite && rest.length > 1) meta.suite = rest[0];
  if (entry.number) {
    let name = rest[rest.length - 1];
    const numbered = entry.number.exec(name);
    if (numbered && numbered[1] !== undefined) {
      const number = Number(numbered[1]);
      if (Number.isSafeInteger(number)) meta.number = number;
      name = name.slice(numbered.index + numbered[0].length);
    }
    meta.status = entry.statuses.find((word) => name.startsWith(`${word}-`)) ?? null;
  }
  return meta;
}
