// Self test for chunk.mjs.
//
//   node --test scripts/doc-index/chunk.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_LINES, chunk, cleanHeading } from './chunk.mjs';

const CONVERTED = [
  '# 1 - FASP General rules',
  '',
  '**Document provenance**',
  '',
  '- Source: `1 - FASP General rules.docx`',
  '- SharePoint: [1 - FASP General rules.docx](https://example.test/a%20very%20long',
  '  /wrapped/link.docx)',
  '- Revised: 2016-04-26, from the file\'s embedded document properties',
  '- Version: not stated',
  '- Pages: 3, as Word renders the library file',
  '- Converted: 2026-11-15 16:14Z',
  '',
  '<a id="page-1"></a>*Page 1*',
  '',
  '## **Navigation**',
  '',
  '1.  **Navigation from FASP Tree:**',
  '',
  '    1.  Upon window Entry all sections of the window will be expanded',
  '',
  '### Left `links`',
  '',
  '<a id="page-2"></a>*Page 2*',
  '',
  'Expand All will always be enabled',
  '',
  '## Validation',
  '',
  'The petition date cannot be later than the removal date.',
  '',
].join('\n');

test('a heading opens a section and the path is the chain of headings above it', () => {
  const { sections } = chunk(CONVERTED);
  assert.deepEqual(sections.map((section) => section.headingPath), [
    '1 - FASP General rules',
    '1 - FASP General rules > Navigation',
    '1 - FASP General rules > Navigation > Left links',
    '1 - FASP General rules > Validation',
  ]);
  assert.deepEqual(sections.map((section) => [section.lineStart, section.lineEnd]),
    [[1, 14], [15, 20], [21, 26], [27, 29]]);
  assert.deepEqual(sections.map((section) => section.level), [1, 2, 3, 2]);
  assert.deepEqual(sections.map((section) => section.ordinal), [0, 1, 2, 3]);
});

test('bold markers, code ticks, anchors and link targets leave a heading', () => {
  assert.equal(cleanHeading('**Navigation**'), 'Navigation');
  assert.equal(cleanHeading('<a id="x"></a>Left `links` and [a doc](b.md)'),
    'Left links and a doc');
});

test('the provenance block is read into fields and kept out of the text', () => {
  const { provenance, sections } = chunk(CONVERTED);
  assert.deepEqual(provenance, {
    source: '`1 - FASP General rules.docx`',
    revised: '2016-04-26, from the file\'s embedded document properties',
    version: 'not stated',
    pages: '3, as Word renders the library file',
    converted: '2026-11-15 16:14Z',
  });
  assert.doesNotMatch(sections[0].body, /provenance|Converted|wrapped/);
  assert.match(sections[0].body, /^# 1 - FASP General rules/);
  assert.match(sections[0].body, /Page 1/);
});

test('a section takes the page of its first line of text', () => {
  const { sections } = chunk(CONVERTED);
  assert.deepEqual(sections.map((section) => section.page), [1, 1, 2, 2]);
});

test('a file with no page anchors has no page numbers', () => {
  const { sections } = chunk('# Title\n\ntext\n');
  assert.equal(sections[0].page, null);
});

test('a hash line inside a fence is not a heading, whatever the fence length', () => {
  const text = [
    '# Record', '', '````text', '# not a heading', '```', '## nor this', '````', '',
    '~~~', '# nor this', '~~~', '', '## Outcome', 'done',
  ].join('\n');
  const { sections } = chunk(text);
  assert.deepEqual(sections.map((section) => section.headingPath),
    ['Record', 'Record > Outcome']);
  assert.equal(sections[0].lineEnd, 12);
});

test('text before the first heading is a section with an empty path', () => {
  const { sections } = chunk('---\nname: x\n---\n\nintro\n\n# Title\n\nbody\n');
  assert.deepEqual(sections.map((section) => section.headingPath), ['', 'Title']);
  assert.deepEqual([sections[0].lineStart, sections[0].lineEnd], [1, 6]);
  assert.equal(sections[0].level, 0);
});

test('a file with no headings is one section, and an empty file is none', () => {
  const plain = chunk('just text\nmore text\n');
  assert.equal(plain.sections.length, 1);
  assert.deepEqual([plain.sections[0].lineStart, plain.sections[0].lineEnd], [1, 2]);
  assert.deepEqual(chunk('').sections, []);
  assert.deepEqual(chunk('\n\n').sections, []);
});

test('a heading with nothing under it is still a section', () => {
  const { sections } = chunk('# One\n## Two\n## Three\ntext\n');
  assert.deepEqual(sections.map((section) => section.body),
    ['# One', '## Two', '## Three\ntext']);
});

test('a heading at the same level replaces the last one in the path', () => {
  const { sections } = chunk('# A\n## B\n### C\n## D\n# E\n');
  assert.deepEqual(sections.map((section) => section.headingPath),
    ['A', 'A > B', 'A > B > C', 'A > D', 'E']);
});

test('a long section is cut at its top level list items', () => {
  const lines = ['## Rules', ''];
  for (let item = 1; item <= 30; item += 1) {
    lines.push(`${item}. Rule ${item}`, '', '    1.  A nested line', '', '    more', '');
  }
  const { sections } = chunk(lines.join('\n'));
  assert.ok(sections.length > 1);
  for (const section of sections) {
    assert.equal(section.headingPath, 'Rules');
    assert.ok(section.lineEnd - section.lineStart + 1 <= MAX_LINES);
  }
  // Every piece after the first starts on a top level item, and no line is lost.
  for (let i = 1; i < sections.length; i += 1) {
    assert.match(lines[sections[i].lineStart - 1], /^\d+\. Rule/);
    assert.equal(sections[i].lineStart, sections[i - 1].lineEnd + 1);
  }
  assert.equal(sections[0].lineStart, 1);
  assert.equal(sections[sections.length - 1].lineEnd, lines.length - 1);
});

test('a long section with no list items is cut at blank lines', () => {
  const lines = ['## Notes', ''];
  for (let para = 1; para <= 50; para += 1) lines.push(`Paragraph ${para}`, 'more', '');
  const { sections } = chunk(lines.join('\n'));
  assert.ok(sections.length > 1);
  for (let i = 1; i < sections.length; i += 1) {
    assert.match(lines[sections[i].lineStart - 1], /^Paragraph/);
    assert.ok(sections[i].lineEnd - sections[i].lineStart + 1 <= MAX_LINES);
  }
});

test('a long table is cut between rows, never on its rule line', () => {
  const lines = ['## Rates', '', '| County | Rate |', '| --- | --- |'];
  for (let row = 1; row <= 200; row += 1) lines.push(`| ${row} | ${row * 2} |`);
  const { sections } = chunk(lines.join('\n'));
  assert.ok(sections.length >= 4);
  for (const section of sections) {
    assert.ok(section.lineEnd - section.lineStart + 1 <= MAX_LINES);
    assert.match(lines[section.lineStart - 1], /^(## Rates|\| County \||\| \d+ \|)/);
  }
  assert.equal(sections[sections.length - 1].lineEnd, lines.length);
});

test('a long fenced block stays whole', () => {
  const lines = ['## Dump', '', '```json'];
  for (let i = 0; i < 150; i += 1) lines.push(`  "key${i}": ${i},`, '');
  lines.push('```');
  const { sections } = chunk(lines.join('\n'));
  assert.equal(sections.length, 1);
  assert.equal(sections[0].lineEnd, lines.length);
});

test('a bare run of hashes is a heading with no text', () => {
  const { sections } = chunk('# Title\n\nintro\n\n##\n\nunder the bare heading\n\n## Next\n');
  assert.deepEqual(sections.map((section) => [section.headingPath, section.lineStart]),
    [['Title', 1], ['Title', 5], ['Title > Next', 9]]);
  assert.deepEqual(sections.map((section) => section.level), [1, 2, 2]);
});

test('closing hashes leave a heading only after a space', () => {
  const { sections } = chunk('# Using C#\n\n## Closed ##\n\n### F# and C# ###\n');
  assert.deepEqual(sections.map((section) => section.headingPath),
    ['Using C#', 'Using C# > Closed', 'Using C# > Closed > F# and C#']);
});

test('a line that starts with inline code does not open a fence', () => {
  const { sections } = chunk('# One\n\n```inline``` text\n\n## Two\n\ntext\n');
  assert.deepEqual(sections.map((section) => section.headingPath), ['One', 'One > Two']);
});

test('a fence indented inside a list item hides the hash lines in it', () => {
  const text = [
    '# Steps', '', '1.  Run this:', '', '    ```bash', '# a comment, not a heading',
    '    ```', '', '## After', 'done',
  ].join('\n');
  const { sections } = chunk(text);
  assert.deepEqual(sections.map((section) => section.headingPath),
    ['Steps', 'Steps > After']);
});

test('a byte order mark does not hide the first heading', () => {
  const { sections } = chunk('﻿# Title\n\ntext\n');
  assert.deepEqual([sections[0].headingPath, sections[0].level], ['Title', 1]);
});

test('windows line endings give the same sections', () => {
  const unix = chunk(CONVERTED);
  const windows = chunk(CONVERTED.replace(/\n/g, '\r\n'));
  assert.deepEqual(windows, unix);
});
