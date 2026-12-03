# Document search

Find a passage in this repository's Markdown with the document search before grepping,
and read only the line ranges it returns.

```bash
node .claude/att-docs/scripts/doc-index/search.mjs "<what you are looking for>"
```

Each hit is a path with a line range, the headings above the section, and an excerpt.
Read the lines the range names. Widen to the rest of the file when the section points
elsewhere or the answer needs the sections around it.

## Narrowing

| To find | Add |
| --- | --- |
| One kind of document | `--kind <kind>`, from the kinds `.claude/doc-index.json` sets |
| One suite's documents | `--suite <name>`, for a kind with suite folders |
| Records in one state | `--status <word>`, for a kind with statuses |
| One numbered record | `--number <n>` |
| Anything under a folder | `--path 'docs/some-folder/*'` |
| More or fewer hits | `--limit 20` |
| Hits to process in a script | `--json` |

A `--kind` the repository does not set exits 2 and lists the kinds it does.

## What to expect

- The query is plain words. Quotes and operators are read as text.
- A column name, a rule id, or part of one finds its section as a substring.
- A misspelled word is corrected to the nearest words the documents hold.
- When no section holds every word, a line on stderr says the hits hold only some of
  them. Treat those as leads, and try fewer or more exact words.
- A hit marked `(edited since staged, may be out of date)` is in a file with unstaged
  edits. Its line range counts the staged text, so read around it.
- Exit 1 with `no section matches` means nothing matched. Fall back to grep before
  concluding the documents are silent, since the search covers tracked Markdown only.
  Exit 2 means a bad argument, a kinds file that cannot be used, or a Node older than
  22.13. Exit 3 means the search itself failed, and says nothing about the documents.
- Common words such as `who`, `can` and `the` are ignored, so a question can be typed as
  a sentence.

Grep is still the right tool for code, for files that are not Markdown, and for an exact
count of every place a string appears.

How the index is built and stored is in [README.md](README.md).
