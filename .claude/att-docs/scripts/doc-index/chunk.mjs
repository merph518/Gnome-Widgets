// Splits one Markdown file into the sections the index stores, and reads the provenance
// block a converted document opens with.
//
// A section runs from an ATX heading to the line before the next one. The text before the
// first heading is a section with an empty heading path. A section longer than MAX_LINES is
// cut again at its top level list items, then at blank lines, then between table rows.
// Line numbers are 1-based and count the file as it is on disk, so a hit opens on the
// right line.

// Bumped whenever the split or the stored text changes shape. A build indexes again every
// file recorded under another version.
export const CHUNKER_VERSION = 2;

// The longest section kept whole. Converted documents run to several thousand lines under
// one heading, and a hit is only useful when it is short enough to read in one go.
export const MAX_LINES = 60;

// A heading is one to six hashes, then nothing or a space and its text. A run of hashes
// at the end closes the heading only when a space comes before it, so "C#" keeps its hash.
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const CLOSING_HASHES = /(?:^|[ \t]+)#+$/;
// A fence may sit at any indent, since one inside a list item is indented with the item.
// The rest of a backtick fence line holds no backtick, which tells it from inline code.
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const PAGE_ANCHOR = /<a id="page-(\d+)"><\/a>/;
const TOP_ITEM = /^(\d+[.)]|[-*+])[ \t]+\S/;
const TABLE_RULE = /^\|[\s:|-]+$/;
const PROVENANCE_START = /^\*\*Document provenance\*\*\s*$/;
const PROVENANCE_ITEM = /^- ([A-Za-z]+): (.*)$/;
const PROVENANCE_KEYS = ['source', 'revised', 'version', 'pages', 'converted'];

// A heading's text without its emphasis markers, code ticks, anchors and link targets.
export function cleanHeading(text) {
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// For each line, whether it sits inside a fenced block, the fence lines included. A fence
// closes only on a bare fence of the same character that is at least as long.
function fencedLines(lines) {
  const inside = new Array(lines.length).fill(false);
  let open = null;
  for (let i = 0; i < lines.length; i += 1) {
    let match = FENCE.exec(lines[i]);
    if (match && match[1][0] === '`' && match[2].includes('`')) match = null;
    if (open) {
      inside[i] = true;
      const closes = match && match[1][0] === open[0] && match[1].length >= open.length
        && lines[i].trim() === match[1];
      if (closes) open = null;
    } else if (match) {
      open = match[1];
      inside[i] = true;
    }
  }
  return inside;
}

// The provenance block: its fields, and the index of its first and last line. The block is
// the bold title line and the list under it, whose items may wrap onto indented lines.
function readProvenance(lines) {
  const start = lines.findIndex((line) => PROVENANCE_START.test(line));
  if (start < 0 || start > 20) return { fields: {}, first: -1, last: -1 };
  const fields = {};
  let last = start;
  let seenItem = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const item = PROVENANCE_ITEM.exec(line);
    if (item) {
      const key = item[1].toLowerCase();
      if (PROVENANCE_KEYS.includes(key)) fields[key] = item[2].trim();
      seenItem = true;
      last = i;
    } else if (/^- /.test(line) || (seenItem && /^\s+\S/.test(line))) {
      seenItem = true;
      last = i;
    } else if (line.trim() !== '' || seenItem) {
      break;
    }
  }
  return { fields, first: start, last };
}

// The three places a long section may be cut, tried in this order: at a top level list
// item, at the first line after a blank one, and between two rows of a table. Each tells
// whether a piece may start at line i.
const CUT_TIERS = [
  (lines, i) => TOP_ITEM.test(lines[i]),
  (lines, i) => lines[i - 1].trim() === '' && lines[i].trim() !== '',
  (lines, i) => lines[i].startsWith('|') && lines[i - 1].startsWith('|')
    && !TABLE_RULE.test(lines[i]),
];

// Cuts first..last into ranges of at most MAX_LINES where the tier's cut points allow it,
// then cuts any range still too long by the next tier. A stretch no tier can cut, such as
// one fenced block, stays whole, however long. A table cut between rows leaves its header
// row in the first piece only.
export function splitRange(lines, fenced, first, last, tier = 0) {
  if (last - first + 1 <= MAX_LINES || tier >= CUT_TIERS.length) return [[first, last]];
  const ranges = [];
  let start = first;
  let candidate = null;
  for (let point = first + 1; point <= last; point += 1) {
    if (fenced[point] || !CUT_TIERS[tier](lines, point)) continue;
    if (point - start > MAX_LINES && candidate !== null) {
      ranges.push([start, candidate - 1]);
      start = candidate;
    }
    candidate = point;
  }
  if (last - start + 1 > MAX_LINES && candidate !== null && candidate > start) {
    ranges.push([start, candidate - 1]);
    start = candidate;
  }
  ranges.push([start, last]);
  return ranges.flatMap(([from, to]) => splitRange(lines, fenced, from, to, tier + 1));
}

// The sections of a file and its provenance fields.
//   { provenance: { source, revised, version, pages, converted },
//     sections: [{ ordinal, headingPath, level, lineStart, lineEnd, page, body }] }
export function chunk(text) {
  // A byte order mark would hide a heading on the first line.
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const fenced = fencedLines(lines);
  const provenance = readProvenance(lines);
  const pageAt = [];
  let page = null;
  for (let i = 0; i < lines.length; i += 1) {
    const anchor = fenced[i] ? null : PAGE_ANCHOR.exec(lines[i]);
    if (anchor) page = Number(anchor[1]);
    pageAt.push(page);
  }

  // The heading blocks: { first, last, level, path }.
  const blocks = [];
  const stack = [];
  let current = { first: 0, level: 0, path: '' };
  for (let i = 0; i < lines.length; i += 1) {
    const heading = fenced[i] ? null : HEADING.exec(lines[i]);
    if (!heading) continue;
    if (i > current.first || current.level > 0) blocks.push({ ...current, last: i - 1 });
    const level = heading[1].length;
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
    const title = (heading[2] ?? '').replace(CLOSING_HASHES, '');
    stack.push({ level, title: cleanHeading(title) });
    const path = stack.map((entry) => entry.title).filter(Boolean).join(' > ');
    current = { first: i, level, path };
  }
  if (lines.length > 0) blocks.push({ ...current, last: lines.length - 1 });

  const sections = [];
  for (const block of blocks) {
    for (const [first, last] of splitRange(lines, fenced, block.first, block.last)) {
      const kept = [];
      for (let i = first; i <= last; i += 1) {
        const hidden = i >= provenance.first && i <= provenance.last;
        kept.push(hidden ? '' : lines[i]);
      }
      const body = kept.join('\n').trim();
      if (body === '' && block.level === 0) continue;
      // The page a section opens on is the anchor in force at its first line of text
      // under the heading, so an anchor between the heading and the text counts. A
      // section that opens before the file's first anchor takes that anchor's page.
      let textLine = last;
      for (let i = first; i <= last; i += 1) {
        const isHeading = block.level > 0 && i === block.first;
        const hidden = i >= provenance.first && i <= provenance.last;
        if (!isHeading && !hidden && lines[i].trim() !== '') { textLine = i; break; }
      }
      sections.push({
        ordinal: sections.length,
        headingPath: block.path,
        level: block.level,
        lineStart: first + 1,
        lineEnd: last + 1,
        page: pageAt[textLine] ?? pageAt[last],
        body,
      });
    }
  }
  return { provenance: provenance.fields, sections };
}
