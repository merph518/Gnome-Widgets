# The document search index

A search over every tracked Markdown file in a repository. A query returns the best
matching sections, each as a path and a line range, so a reader opens the passage that
answers the question and not the whole document.

The Markdown files are the only source. The index is a SQLite file built from them. It is
never committed, and it can be deleted at any time: the next build or search writes it
again.

| File | What it is |
| --- | --- |
| `search.mjs` | Brings the index up to date, then prints the best sections for a query |
| `build.mjs` | Brings the index up to date, empties it, prunes it, or reports its counts |
| `chunk.mjs` | Splits one file into sections and reads a converted document's provenance block |
| `store.mjs` | Opens the database and keeps its tables |
| `git.mjs` | Lists a worktree's tracked Markdown, reads content, and finds the git folder |
| `kinds.mjs` | Reads a repository's kinds file and the fields a path carries |
| `kinds.example.json` | A kinds file with suites, numbers and statuses, to copy from |
| `session-note.md` | The rule that sends a session to the search, for a repository to import |
| `fixture.mjs` | The throwaway repository the self tests build |

## What it needs

Node 22.13 or later, for the `node:sqlite` module, and git. Nothing is installed and no
service runs. On an older Node both commands print the version needed and exit 2.

## Using it in a repository

A repository that vendors Overmind at `.claude/att-docs/` already holds the unit, at
`.claude/att-docs/scripts/doc-index/`. Run the commands from anywhere in the checkout:
they find its top folder and index that checkout's tracked Markdown, not Overmind's. A
copy kept to part of the tree with `paths=` adds `scripts/doc-index` to it.

To send sessions to the search before they grep, add this line to the repository's
`CLAUDE.md`, which imports [session-note.md](session-note.md) from the vendored copy:

```
@.claude/att-docs/scripts/doc-index/session-note.md
```

A harness that does not read `@` imports gets the note's text copied in instead. A
repository with its own narrowing examples, such as the kinds and suites it uses most,
adds them under the import.

Vendored files are tracked, so the unit's own Markdown is indexed too, as the `skill`
kind under the default kinds.

## Kinds

Every path has a kind, which `--kind` filters on. A repository sets its kinds in
`.claude/doc-index.json` at the top of its checkout. Without that file the default kinds
apply:

| Prefix | Kind |
| --- | --- |
| `docs/adr/` | `adr` |
| `.claude/` | `skill` |
| anything else | `other` |

A kinds file replaces the defaults with its own list. Each entry names a prefix, which
ends in `/`, and a kind. The first prefix that matches a path gives its kind, so a
longer prefix goes before a shorter one, and two prefixes may share a kind. A path no
prefix matches is `other`, a name an entry cannot take. An entry can also say where a
path's suite, number and status come from:

| Field | What it does |
| --- | --- |
| `suite` | `true` when the folder right under the prefix names a suite, for `--suite`. A file directly under the prefix has none |
| `number` | A regular expression with one capture group, matched against the file name. The group is the number, for `--number` |
| `statuses` | Words a file name opens with, followed by a dash, for `--status`. They are read after the part `number` matched, so they need `number` |

[kinds.example.json](kinds.example.json) sets application documents under `docs/apps/`
with suite folders, and SIR records under `docs/SIRs/` with suite folders, a number from
`SIR_<n>_` and a status word such as `raised` or `migrated`. A repository with that
layout copies it to `.claude/doc-index.json`.

`DOC_INDEX_CONFIG` names another kinds file, relative to the top of the checkout. A kinds
file that is not JSON, or holds an entry the list above does not allow, stops both
commands with exit 2 and a message naming the file and the entry.

The kinds file is read from the working tree, while the content is read from what git
has staged. The kind, suite, number and status are read from the path at query time, so
an edit to the kinds file applies to the next search with no rebuild.

## Searching

```bash
node .claude/att-docs/scripts/doc-index/search.mjs "petition date later than removal date"
```

```
docs/apps/CONNECTIONS/REM1.2.1-Select-Removal-Petition-Date.md:60-119  REM1.2.1 Select  p.2
  ...The Removal Petition/ VPA Signature Date checklist will have two columns...
```

Each hit is two lines. The first holds the path with the section's first and last line,
the chain of headings above the section, and the page when the document carries page
anchors. The second is an excerpt around the match. Read the lines the range names.

| Option | What it does |
| --- | --- |
| `--kind <kind>` | Only one kind, from the repository's kinds or the defaults |
| `--suite <name>` | Only documents under that suite folder, such as `BCA`, in any case |
| `--status <word>` | Only documents whose file name carries that status, such as `migrated` |
| `--number <n>` | Only documents whose file name carries that number. `--sir` is the same option |
| `--path <glob>` | Only paths matching the glob, such as `'docs/apps/AIMS/*'` |
| `--limit <n>` | How many sections to print, 10 unless given and 1000 at most |
| `--json` | Print the hits as a JSON array, with the search that answered each |

A query is answered by the first of four searches that finds anything:

1. Every word, stemmed, so `submitting` finds `submitted`. A match in a heading ranks above
   a match in the text.
2. Every term as a substring, so `person_fu` finds `nm_person_full`. A query that reads as
   one identifier starts here: no spaces, and a digit, a capital after a small letter, or
   one of `.`, `_`, `-`, `/` and `:` in it.
3. Every word after the ones no document holds are replaced by their nearest spellings, so
   `petitoin` finds `petition`.
4. Any one of the words.

When the first search did not answer, a line on stderr says which one did. Stdout holds
hits only.

Common words such as `who`, `can`, `a` and `the` are left out of the search, so a question
typed as a sentence is searched by the words that carry it. A query made only of common
words is searched as typed. A bare `--` ends the options, for a query that starts with
dashes.

The search reads what git has staged. A hit in a file with unstaged edits is marked
`(edited since staged, may be out of date)`, since its line range counts the staged text.
A file that is not tracked is not searched. A file in a merge conflict is searched as this
branch's side of it.

Exit codes: 0 with hits; 1 with none; 2 for bad arguments, a folder outside a git checkout,
a kinds file that cannot be used, or a Node without `node:sqlite`; 3 after a failure while
reading or writing. `build.mjs` exits 1 after a failure.

## Building

A search builds first, so a build by hand is rarely needed.

```bash
node .claude/att-docs/scripts/doc-index/build.mjs            # index what the database lacks
node .claude/att-docs/scripts/doc-index/build.mjs --status   # counts, and what is missing
node .claude/att-docs/scripts/doc-index/build.mjs --full     # empty it and index everything
node .claude/att-docs/scripts/doc-index/build.mjs --prune    # then drop what no worktree holds
```

A first build of a repository with about 40 MB of Markdown takes about ten seconds. After
that a build reads only the files whose content changed, and with nothing changed it
returns in a tenth of a second.

## Where the index lives

Each repository has its own database, shared by every worktree of that repository on the
workstation:

```
$XDG_CACHE_HOME/doc-index/<folder>-<hash>/index-s<schema>-c<chunker>.sqlite
```

`~/.cache` stands in when `XDG_CACHE_HOME` is unset. `<folder>` is the name of the
repository's main checkout folder, and `<hash>` is the first twelve hex digits of the
SHA-256 of its git folder's absolute path, so the main checkout and its linked worktrees
find the same file, and two repositories never share one. `DOC_INDEX_DB` names another
path. The file is about 200 MB for 41 MB of Markdown, and the substring index is three
fifths of that.

Repositories do not share a database, even when they hold the same documents. The table
of known words drives the spelling correction, and a word one repository holds would
read as correctly spelled in another, so a misspelled query there would skip the
correction and return different hits. Two repositories holding a copy of the same
documents each index it once.

A database for a repository that has been moved or deleted is not removed by anything
here; delete its folder by hand.

The two numbers in the file name are `SCHEMA_VERSION` from `store.mjs` and
`CHUNKER_VERSION` from `chunk.mjs`. Worktrees on commits that carry different versions
each build and read their own file, so one never empties the other's. A file for versions
no worktree carries any more is not removed by anything here; delete it by hand.

Worktrees sit on different commits, so content is stored by git blob hash and not by path.
A file that is the same in ten worktrees is stored once. A search loads the path of every
tracked Markdown file in its own worktree and returns only sections of content that
worktree holds, under that worktree's paths. Content a worktree no longer holds stays
until `--prune`, because another worktree may still hold it. A prune that drops anything
also writes the `term` table again from what is left.

Several sessions can search and build at once. The file runs in WAL mode, a writer waits
for the lock, and a blob another build already wrote is skipped.

## The tables

| Table | One row per | Holds |
| --- | --- | --- |
| `blob` | indexed file content | blob hash, byte count, chunker version, provenance fields |
| `section` | section of a blob | heading path, heading level, first and last line, page, text |
| `section_fts` | section | FTS5 over heading path and text, stemmed words |
| `section_tri` | section | FTS5 over the same columns with the trigram tokenizer |
| `term` | word seen in any section | the word, for correcting a misspelled query |
| `meta` | setting | the schema version |

The two FTS5 tables are external content tables over `section`, kept in step by triggers,
so the text is stored once.

The provenance fields are the ones a converted document opens with: source, revised,
version, pages and converted. The block itself is left out of the searchable text.

## How a file is split

- A section runs from a heading to the line before the next heading. Its heading path is
  the chain of headings above it, without emphasis markers.
- Text before the first heading is a section with an empty heading path.
- A section longer than 60 lines is cut at its top level list items, then at blank lines,
  then between table rows. A stretch none of those can cut, such as one long fenced block,
  stays whole. A table cut between rows keeps its header row in the first piece only.
- A `#` line inside a fenced block is not a heading, at any indent of the fence. A bare
  run of hashes is a heading with no text.
- The page is the page anchor in force at the section's first line of text.

`CHUNKER_VERSION` in `chunk.mjs` is bumped when the split changes, and `SCHEMA_VERSION` in
`store.mjs` when the tables change. Either one moves the build to a new file, which the
next search fills. A file `DOC_INDEX_DB` names keeps its name, so there a build drops
content split by another chunker version, and an open empties tables of another schema
version.

## Self tests

```bash
for f in scripts/doc-index/*.test.mjs; do node --test "$f"; done
```

The tests build small repositories and databases in a temporary folder, and touch
neither this repository nor a real index. `consumer.test.mjs` copies the unit to the
vendored path in a throwaway checkout and runs both commands there. On a Node without
`node:sqlite` the tests that open a database are skipped, and the test that the commands
exit 2 still runs.
