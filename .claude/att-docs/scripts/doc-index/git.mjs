// What the index reads from git: the tracked Markdown of a worktree with each file's blob
// hash, the content of blobs, the worktrees of a repository, and its git folder.
//
// Every listing uses -z, since some tracked names hold characters git would otherwise
// quote.

import { spawnSync } from 'node:child_process';

const MAX_BUFFER = 1024 * 1024 * 1024;
const MARKDOWN = '*.md';

// Thrown when a folder is not inside a git checkout. The commands turn it into exit 2.
export class NotARepositoryError extends Error {
  constructor(cwd) {
    super(`doc-index runs inside a git checkout, and ${cwd} is not in one`);
    this.name = 'NotARepositoryError';
  }
}

function git(root, args, input) {
  const result = spawnSync('git', args, { cwd: root, input, maxBuffer: MAX_BUFFER });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`);
  }
  return result.stdout;
}

// The top folder of the checkout that holds cwd.
export function repoRoot(cwd = process.cwd()) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd, encoding: 'utf8',
  });
  if (result.error || result.status !== 0) throw new NotARepositoryError(cwd);
  return result.stdout.trim();
}

// The tracked Markdown files of a worktree as [{ path, sha }], regular files only. A file
// in a merge conflict has no merged entry, and is listed by this branch's side of it.
export function listMarkdown(root) {
  const out = git(root, ['ls-files', '-s', '-z', '--', MARKDOWN]).toString('utf8');
  const files = [];
  for (const entry of out.split('\0')) {
    if (entry === '') continue;
    const tab = entry.indexOf('\t');
    const [mode, sha, stage] = entry.slice(0, tab).split(' ');
    if ((stage !== '0' && stage !== '2') || !mode.startsWith('100')) continue;
    files.push({ path: entry.slice(tab + 1), sha });
  }
  return files;
}

// The tracked Markdown paths whose file on disk differs from the indexed blob.
export function modifiedPaths(root) {
  const out = git(root, ['ls-files', '-m', '-z', '--', MARKDOWN]).toString('utf8');
  return new Set(out.split('\0').filter(Boolean));
}

// The content of each blob, as a Map from hash to Buffer, read in one git process.
export function readBlobs(root, shas) {
  const contents = new Map();
  if (shas.length === 0) return contents;
  const out = git(root, ['cat-file', '--batch'], `${shas.join('\n')}\n`);
  let at = 0;
  while (at < out.length) {
    const lineEnd = out.indexOf(0x0a, at);
    const [sha, type, size] = out.subarray(at, lineEnd).toString('utf8').split(' ');
    if (type !== 'blob') throw new Error(`git cat-file: ${sha} is ${type}, not a blob`);
    const start = lineEnd + 1;
    const end = start + Number(size);
    contents.set(sha, out.subarray(start, end));
    at = end + 1;
  }
  return contents;
}

// The top folder of every worktree of the repository that still exists on disk.
export function worktreeRoots(root) {
  const out = git(root, ['worktree', 'list', '--porcelain', '-z']).toString('utf8');
  return out.split('\0')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

// The git folder every worktree of the repository shares, as an absolute path. The main
// checkout and each linked worktree give the same folder.
export function commonDir(root) {
  const out = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return out.toString('utf8').trim();
}
