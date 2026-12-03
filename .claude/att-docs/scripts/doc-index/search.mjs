#!/usr/bin/env node
// Searches the tracked Markdown of the worktree it runs in and prints the best sections,
// each as a path and a line range.
//
//   node <unit folder>/search.mjs "<query>" [options]
//
//   --kind <kind>     only one kind of document, from the kinds kinds.mjs reads
//   --suite <name>    only documents under that suite folder
//   --status <word>   only documents whose file name carries that status
//   --number <n>      only the document whose file name carries that number; --sir is
//                     the same option
//   --path <glob>     only paths matching the glob, such as 'docs/apps/BCA/*'
//   --limit <n>       how many sections to print, 10 unless given
//   --json            print the hits as a JSON array
//
// The index is brought up to date first. A query is answered by the first of these that
// finds anything: every word, stemmed; every term as a substring, through the trigram
// index; every word after correcting the ones no document holds; any word. A query that
// looks like an identifier tries the substring search first. The line that reports the
// index and which search answered goes to stderr, so stdout holds hits only.
//
// Common words such as "who", "can" and "the" are left out of the search unless the query
// holds nothing else. A bare -- ends the options, for a query that starts with dashes.
//
// A hit in a file with uncommitted edits is searched as it was last staged and is marked.
// Exit codes: 0 with hits; 1 with none; 2 bad arguments, a folder outside a git checkout,
// a kinds file that cannot be used, or a Node without node:sqlite; 3 a failure while
// reading or writing.

import { fileURLToPath } from 'node:url';
import { build, reportError } from './build.mjs';
import { commonDir, listMarkdown, modifiedPaths, repoRoot } from './git.mjs';
import { kindNames, loadKinds, pathMeta } from './kinds.mjs';
import { defaultDbPath, openStore } from './store.mjs';

export const DEFAULT_LIMIT = 10;
// The most hits one search prints. A reader past the first few hundred sections is better
// served by a narrower query.
export const MAX_LIMIT = 1000;
// The exit code for a failure while reading or writing, kept apart from 1, which says the
// search ran and nothing matched.
export const EXIT_FAILED = 3;

// How far above the text a match in the heading path ranks.
const HEADING_WEIGHT = 4.0;
// The length of the excerpt printed under a hit, in the index's own tokens: words for the
// word index, three-character pieces for the trigram index, where 64 is the most allowed.
const SNIPPET_TOKENS = { section_fts: 24, section_tri: 64 };
// The corrected spellings tried for one unknown word.
const CORRECTIONS = 5;

// Loads the worktree's path to blob map into a temporary table, with the fields each path
// carries under the given kinds, so one query joins hits to this worktree's paths and
// filters on them.
function loadWorktree(db, root, kinds) {
  const dirty = modifiedPaths(root);
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS wt (
      path TEXT NOT NULL, sha TEXT NOT NULL, kind TEXT NOT NULL, suite TEXT,
      number INTEGER, status TEXT, dirty INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS temp.wt_sha ON wt (sha);
    DELETE FROM wt;`);
  const insert = db.prepare('INSERT INTO wt VALUES (?, ?, ?, ?, ?, ?, ?)');
  const files = listMarkdown(root);
  db.exec('BEGIN;');
  try {
    for (const file of files) {
      const meta = pathMeta(file.path, kinds);
      insert.run(file.path, file.sha, meta.kind, meta.suite, meta.number, meta.status,
        dirty.has(file.path) ? 1 : 0);
    }
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }
}

// Words too common to tell one section from another. A question such as "who can approve
// a FASP" is searched as "approve FASP", so boilerplate holding "who" and "can" does not
// outrank the passage. A query made only of these words is searched as typed.
const COMMON_WORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'do',
  'does', 'for', 'from', 'has', 'have', 'how', 'if', 'in', 'is', 'it', 'its', 'of', 'on',
  'or', 'that', 'the', 'their', 'there', 'this', 'to', 'was', 'what', 'when', 'where',
  'which', 'who', 'why', 'will', 'with']);

// The words of a query that carry its meaning: every word but the common ones, or every
// word when nothing else is left.
export function meaningfulWords(query) {
  const words = queryWords(query);
  const kept = words.filter((word) => !COMMON_WORDS.has(word));
  return kept.length > 0 ? kept : words;
}

// An FTS5 string: the text in double quotes, with any quote inside it doubled.
function quoted(text) {
  return `"${text.replace(/"/g, '""')}"`;
}

// The words of a query, lower case, as the word index sees them.
export function queryWords(query) {
  return query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

// Whether a query reads as one identifier: no spaces, and a digit, a joining character or
// a capital inside a word.
export function looksLikeIdentifier(query) {
  const text = query.trim();
  if (text === '' || /\s/.test(text)) return false;
  return /\d/.test(text) || /[._\-/:]/.test(text) || /[a-z][A-Z]/.test(text);
}

// The edit distance between two words, or more than max when it exceeds max.
export function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let twoBack = null;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const swap = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, swap);
      // Two letters in the wrong order count once, since that is the commonest slip.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], twoBack[j - 2] + 1);
      }
      best = Math.min(best, row[j]);
    }
    if (best > max) return max + 1;
    twoBack = previous;
    previous = row;
  }
  return Math.min(previous[b.length], max + 1);
}

// The indexed words nearest a word no document holds: within one edit for a short word and
// two for a longer one, nearest first.
function corrections(db, word) {
  const max = word.length <= 5 ? 1 : 2;
  const rows = db.prepare('SELECT word FROM term WHERE length(word) BETWEEN ? AND ?')
    .all(word.length - max, word.length + max);
  return rows
    .map((row) => ({ word: row.word, distance: editDistance(word, row.word, max) }))
    .filter((entry) => entry.distance <= max)
    .sort((a, b) => a.distance - b.distance || a.word.localeCompare(b.word))
    .slice(0, CORRECTIONS)
    .map((entry) => entry.word);
}

// The query with each unknown word replaced by its nearest indexed words, or null when no
// word was replaced.
function correctedMatch(db, words) {
  const known = db.prepare('SELECT 1 AS found FROM term WHERE word = ?');
  let changed = false;
  const parts = [];
  for (const word of words) {
    if (word.length < 4 || known.get(word)) { parts.push(quoted(word)); continue; }
    const near = corrections(db, word);
    if (near.length === 0) { parts.push(quoted(word)); continue; }
    changed = true;
    parts.push(`(${near.map(quoted).join(' OR ')})`);
  }
  return changed ? parts.join(' AND ') : null;
}

function filterClauses(options) {
  const clauses = [];
  const values = [];
  const add = (sql, value) => { clauses.push(sql); values.push(value); };
  if (options.suite) add('lower(wt.suite) = lower(?)', options.suite);
  if (options.kind) add('wt.kind = ?', options.kind);
  if (options.status) add('wt.status = ?', options.status);
  if (options.number !== undefined) add('wt.number = ?', options.number);
  if (options.path) add('wt.path GLOB ?', options.path);
  return { sql: clauses.map((clause) => ` AND ${clause}`).join(''), values };
}

function runMatch(db, table, match, options) {
  const filters = filterClauses(options);
  const rows = db.prepare(`
    SELECT wt.path, wt.dirty, wt.kind, wt.suite, wt.number, wt.status, s.heading_path,
      s.line_start, s.line_end, s.page,
      bm25(${table}, ${HEADING_WEIGHT}, 1.0) AS score,
      snippet(${table}, 1, '', '', '...', ${SNIPPET_TOKENS[table]}) AS snippet
    FROM ${table}
    JOIN section s ON s.id = ${table}.rowid
    JOIN wt ON wt.sha = s.blob_sha
    WHERE ${table} MATCH ?${filters.sql}
    ORDER BY score, wt.path, s.line_start
    LIMIT ?`).all(match, ...filters.values, options.limit ?? DEFAULT_LIMIT);
  return rows.map((row) => ({
    path: row.path,
    lineStart: Number(row.line_start),
    lineEnd: Number(row.line_end),
    heading: row.heading_path,
    page: row.page === null ? null : Number(row.page),
    kind: row.kind,
    suite: row.suite,
    number: row.number === null ? null : Number(row.number),
    status: row.status,
    edited: Number(row.dirty) === 1,
    score: Number(row.score),
    snippet: row.snippet.replace(/\s+/g, ' ').trim(),
  }));
}

// The searches a query is put through, in the order they are tried.
function strategies(db, query) {
  const words = meaningfulWords(query);
  const terms = query.trim().split(/\s+/)
    .filter((term) => [...term].length >= 3 && !COMMON_WORDS.has(term.toLowerCase()));
  const byWords = words.length === 0 ? null
    : { via: 'words', table: 'section_fts', match: () => words.map(quoted).join(' AND ') };
  const bySubstring = terms.length === 0 ? null
    : { via: 'substring', table: 'section_tri', match: () => terms.map(quoted).join(' AND ') };
  const bySpelling = words.length === 0 ? null
    : { via: 'spelling', table: 'section_fts', match: () => correctedMatch(db, words) };
  const byAnyWord = words.length < 2 ? null
    : { via: 'any-word', table: 'section_fts', match: () => words.map(quoted).join(' OR ') };
  const order = looksLikeIdentifier(query)
    ? [bySubstring, byWords, bySpelling, byAnyWord]
    : [byWords, bySubstring, bySpelling, byAnyWord];
  return order.filter(Boolean);
}

// Searches the worktree at root, reading the fields of each path under kinds. Returns
// { via, hits }, where via names the search that answered and is null when nothing
// matched.
export function search(db, root, query, options = {}, kinds = loadKinds(root)) {
  loadWorktree(db, root, kinds);
  for (const strategy of strategies(db, query)) {
    const match = strategy.match();
    if (!match) continue;
    const hits = runMatch(db, strategy.table, match, options);
    if (hits.length > 0) return { via: strategy.via, hits };
  }
  return { via: null, hits: [] };
}

// One hit as the two lines the command prints.
export function formatHit(hit) {
  const head = [`${hit.path}:${hit.lineStart}-${hit.lineEnd}`];
  if (hit.heading) head.push(hit.heading);
  if (hit.page !== null) head.push(`p.${hit.page}`);
  if (hit.edited) head.push('(edited since staged, may be out of date)');
  return `${head.join('  ')}\n  ${hit.snippet}`;
}

const VALUE_OPTIONS = ['suite', 'kind', 'status', 'number', 'sir', 'path', 'limit'];
// Options that are another name for one above.
const ALIASES = { sir: 'number' };
const USAGE = 'usage: search.mjs "<query>" [--kind <kind>] [--suite <name>] '
  + '[--status <word>] [--number <n>] [--path <glob>] [--limit <n>] [--json]\n';

// The command line as { query, options, json }, or { error } naming what is wrong.
export function parseArgs(argv) {
  const options = {};
  const words = [];
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    // Everything after a bare -- is the query, so a query may itself start with dashes.
    if (arg === '--') { words.push(...argv.slice(i + 1)); break; }
    if (arg === '--json') { json = true; continue; }
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const equals = arg.indexOf('=');
    const name = arg.slice(2, equals < 0 ? undefined : equals);
    if (!VALUE_OPTIONS.includes(name)) return { error: `unknown option --${name}` };
    const value = equals < 0 ? argv[i += 1] : arg.slice(equals + 1);
    if (value === undefined || value === '' || (equals < 0 && value.startsWith('--'))) {
      return { error: `--${name} needs a value` };
    }
    options[ALIASES[name] ?? name] = value;
  }
  for (const [name, most] of [['number', Number.MAX_SAFE_INTEGER], ['limit', MAX_LIMIT]]) {
    if (options[name] === undefined) continue;
    const number = Number(options[name]);
    if (!/^\d+$/.test(options[name]) || number > most || (name === 'limit' && number < 1)) {
      return { error: `--${name} takes a whole number`
        + (name === 'limit' ? ` from 1 to ${MAX_LIMIT}` : '') };
    }
    options[name] = number;
  }
  const query = words.join(' ').trim();
  if (query === '') return { error: 'a query is needed' };
  return { query, options, json };
}

const VIA_NOTES = {
  substring: 'no section holds every word; these hold every term as a substring',
  spelling: 'no section holds every word as typed; these match the nearest spellings',
  'any-word': 'no section holds every word; these hold at least one',
};

export async function main(argv, { cwd = process.cwd(), env = process.env,
  stdout = process.stdout, stderr = process.stderr } = {}) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    stderr.write(`doc-index: ${parsed.error}\n${USAGE}`);
    return 2;
  }
  let db;
  try {
    const root = repoRoot(cwd);
    const kinds = loadKinds(root, env);
    const names = kindNames(kinds);
    if (parsed.options.kind && !names.includes(parsed.options.kind)) {
      stderr.write(`doc-index: --kind is one of ${names.join(', ')}\n${USAGE}`);
      return 2;
    }
    db = await openStore(defaultDbPath(env, commonDir(root)));
    const built = build(db, root);
    if (built.indexed > 0) {
      stderr.write(`doc-index: indexed ${built.indexed} changed files first\n`);
    }
    const { via, hits } = search(db, root, parsed.query, parsed.options, kinds);
    if (VIA_NOTES[via]) stderr.write(`doc-index: ${VIA_NOTES[via]}\n`);
    if (parsed.json) stdout.write(`${JSON.stringify(hits.map((hit) => ({ ...hit, via })),
      null, 2)}\n`);
    else if (hits.length > 0) stdout.write(`${hits.map(formatHit).join('\n')}\n`);
    if (hits.length === 0) stderr.write('doc-index: no section matches\n');
    return hits.length > 0 ? 0 : 1;
  } catch (error) {
    return reportError(error, stderr) === 2 ? 2 : EXIT_FAILED;
  } finally {
    db?.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
