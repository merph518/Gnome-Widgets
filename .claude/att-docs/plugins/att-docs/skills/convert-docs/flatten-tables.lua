-- Rewrites every table so it can be written as a Markdown pipe table.
--
-- Pipe tables are the only table syntax that renders outside Pandoc. A grid
-- table shows up in a Markdown viewer as one run-together paragraph of pluses
-- and pipes, and the writers that do not support grid tables replace the whole
-- table with the text [TABLE], which loses the contents outright.
--
-- Two things stop a Word table from being a pipe table, and both are fixed
-- here. A cell holding a list or several paragraphs is block content, which
-- pipe syntax cannot hold, so it is flattened to one line of text. A cell
-- spanning rows or columns has no pipe equivalent, so it is expanded into the
-- individual cells it covers, keeping the grid rectangular.
--
-- A numbered or lettered list in a cell keeps the label Word draws on each
-- item, written at the front of the item's text.
--
-- A table nested inside a cell is flattened the same way, one line of the
-- cell per row of the inner table. The lines are separated by a <br>, which
-- GitHub and the common Markdown viewers draw as a line break inside a pipe
-- table cell, and the cells of each row are joined by a semicolon in Word's
-- order.

local List = require 'pandoc.List'

-- The list labels live beside this filter, in list-labels.lua.
package.path = pandoc.path.directory(PANDOC_SCRIPT_FILE) .. '/?.lua;' .. package.path
local labels = require 'list-labels'

-- Whether the text so far already ends in punctuation that separates it from
-- what follows, so that a lead-in like "the following columns:" does not become
-- "the following columns:;".
local function ends_open(inlines)
  for i = #inlines, 1, -1 do
    local last = inlines[i]
    if last.t == 'Str' then
      local text = last.text
      return text:sub(-1):match('[:;,.%-]') == nil
    elseif last.t ~= 'Space' and last.t ~= 'SoftBreak' and last.t ~= 'LineBreak' then
      return true
    end
  end
  return false
end

local flatten_blocks

-- A pipe table row is one line, so a line break inside a cell is what a Word
-- author pressed shift and enter for and pipe syntax cannot hold. Left in
-- place it forces the writer to fall back to HTML for the whole table.
local function strip_breaks(inlines)
  -- Walked as a block rather than looped over, so a break nested inside emphasis
  -- or a link is reached too.
  local plain = pandoc.walk_block(pandoc.Plain(inlines), {
    LineBreak = function(_) return pandoc.Space() end,
    SoftBreak = function(_) return pandoc.Space() end,
  })
  return plain.content
end

-- The one line break a flattened cell keeps. It is written as raw Markdown, so
-- the writer neither escapes it nor treats it as a reason to fall back to HTML.
local function line_break()
  return pandoc.RawInline('markdown', '<br>')
end

-- Starts the addition on a line of its own within the cell.
local function join_line(target, addition)
  if #addition == 0 then
    return target
  end
  if #target > 0 then
    target:insert(line_break())
  end
  target:extend(addition)
  return target
end

local function is_blank(inlines)
  return pandoc.utils.stringify(pandoc.Plain(inlines)):match('%S') == nil
end

-- One row of a nested table as one line: its cells in Word's order, joined by
-- a semicolon. A cell Word merges down several rows is held only by the first
-- row it spans, so the rows beneath it simply have one cell fewer; the empty
-- cells a span leaves once the table is expanded are dropped for the same
-- reason.
local function flatten_row(row)
  local out = List:new{}
  for _, cell in ipairs(row.cells) do
    local text = strip_breaks(flatten_blocks(cell.contents))
    if not is_blank(text) then
      if #out > 0 then
        out:insert(pandoc.Str(';'))
        out:insert(pandoc.Space())
      end
      out:extend(text)
    end
  end
  return out
end

-- Every row of a nested table, head first and foot last, one line each.
local function flatten_table(tbl)
  local rows = List:new{}
  rows:extend(tbl.head.rows)
  for _, body in ipairs(tbl.bodies) do
    rows:extend(body.head)
    rows:extend(body.body)
  end
  rows:extend(tbl.foot.rows)
  local out = List:new{}
  for _, row in ipairs(rows) do
    out = join_line(out, flatten_row(row))
  end
  return out
end

local function join(target, addition)
  if #addition == 0 then
    return target
  end
  if #target > 0 then
    if ends_open(target) then
      target:insert(pandoc.Str(';'))
    end
    target:insert(pandoc.Space())
  end
  target:extend(addition)
  return target
end

local function flatten_items(items)
  local out = List:new{}
  for _, item in ipairs(items) do
    out = join(out, flatten_blocks(item))
  end
  return out
end

-- The number Word draws on each item of a list in a cell. The Markdown a cell
-- is flattened to has no list to draw it, so it goes into the text. A column of
-- item numbers is a list of empty items, one per row, each counting on from the
-- row above; without its number such a cell comes out empty. The labels are
-- the ones list-markers.lua writes outside tables.

-- A function giving the label of each item of an ordered list by its index,
-- or nil when Word draws none. A level Word draws without a number, numFmt
-- none, reads with neither a style nor a delimiter. So does a level that sets
-- no numFmt at all, which Word draws as digits; the two read the same, and
-- leaving the label off never puts in a number Word does not draw. Any other
-- style Pandoc does not know, such as Word's zero-padded digits, is drawn as
-- digits, and so is a letter or numeral below 1, which has none.
local function label_for(attributes)
  local start = attributes.start
  if start >= labels.UNNUMBERED_START
    or (attributes.style == 'DefaultStyle' and attributes.delimiter == 'DefaultDelim') then
    return nil
  end
  return function(index)
    local number = start + index - 1
    local label = labels.LETTERED[attributes.style]
    local text = (label ~= nil and number >= 1) and label(number) or tostring(number)
    return labels.marker(text, attributes.delimiter)
  end
end

-- An ordered list's items, each opening with the label Word draws on it. An
-- empty item is its label alone.
local function flatten_ordered(list)
  local label = label_for(list.listAttributes)
  if label == nil then
    return flatten_items(list.content)
  end
  local out = List:new{}
  for index, item in ipairs(list.content) do
    local text = List:new{pandoc.Str(label(index))}
    local rest = flatten_blocks(item)
    if #rest > 0 then
      text:insert(pandoc.Space())
      text:extend(rest)
    end
    out = join(out, text)
  end
  return out
end

-- Reduces a list of blocks to a single line of inlines, keeping every boundary
-- the reader needs: the items of a list stay separated, which is what makes
-- this worth writing rather than calling blocks_to_inlines, since that runs the
-- items of a list together into one word. A nested table, and whatever follows
-- it, starts on a line of its own.
flatten_blocks = function(blocks)
  local out = List:new{}
  for index, block in ipairs(blocks) do
    local t = block.t
    if t == 'Table' then
      out = join_line(out, flatten_table(block))
      local rest = List:new{}
      for later = index + 1, #blocks do
        rest:insert(blocks[later])
      end
      return join_line(out, flatten_blocks(rest))
    elseif t == 'Para' or t == 'Plain' or t == 'Header' then
      out = join(out, List:new(block.content))
    elseif t == 'BulletList' then
      out = join(out, flatten_items(block.content))
    elseif t == 'OrderedList' then
      out = join(out, flatten_ordered(block))
    elseif t == 'DefinitionList' then
      for _, entry in ipairs(block.content) do
        out = join(out, List:new(entry[1]))
        out = join(out, flatten_items(entry[2]))
      end
    elseif t == 'BlockQuote' or t == 'Div' then
      out = join(out, flatten_blocks(block.content))
    elseif t == 'LineBlock' then
      for _, line in ipairs(block.content) do
        out = join(out, List:new(line))
      end
    elseif t == 'CodeBlock' then
      out = join(out, List:new{pandoc.Code(block.text)})
    elseif t == 'RawBlock' then
      out = join(out, List:new{pandoc.Str(block.text)})
    elseif t ~= 'HorizontalRule' then
      out = join(out, List:new{pandoc.Str(pandoc.utils.stringify(block))})
    end
  end
  return out
end

local function empty_cell()
  return pandoc.Cell({pandoc.Plain({})})
end

-- Expands the spanned cells of a set of rows so every row holds one cell per
-- column. A cell spanning columns leaves empty cells beside it; a cell spanning
-- rows leaves an empty cell in each row beneath it.
local function expand(rows, width)
  local out = List:new{}
  local carried = {}
  for _, row in ipairs(rows) do
    local cells = List:new{}
    local source = 1
    local column = 1
    while column <= width do
      if (carried[column] or 0) > 0 then
        carried[column] = carried[column] - 1
        cells:insert(empty_cell())
        column = column + 1
      elseif source <= #row.cells then
        local cell = row.cells[source]
        source = source + 1
        local across = math.max(1, cell.col_span)
        local down = math.max(1, cell.row_span)
        cell.col_span = 1
        cell.row_span = 1
        cell.contents = {pandoc.Plain(strip_breaks(flatten_blocks(cell.contents)))}
        cells:insert(cell)
        if down > 1 then
          carried[column] = down - 1
        end
        column = column + 1
        for _ = 2, across do
          if column > width then
            break
          end
          if down > 1 then
            carried[column] = down - 1
          end
          cells:insert(empty_cell())
          column = column + 1
        end
      else
        cells:insert(empty_cell())
        column = column + 1
      end
    end
    out:insert(pandoc.Row(cells, row.attr))
  end
  return out
end

function Table(tbl)
  local width = #tbl.colspecs
  if width == 0 then
    return tbl
  end

  -- The head, body and foot objects are mutated in place: this Lua API exposes
  -- no constructor for any of the three.
  local head_rows = expand(tbl.head.rows, width)
  for _, body in ipairs(tbl.bodies) do
    body.head = expand(body.head, width)
    body.body = expand(body.body, width)
    body.row_head_columns = 0
  end

  -- A pipe table has to open with a header row. A Word table that starts
  -- straight into its data leaves the header empty, so the first row of the
  -- body moves up into it.
  if #head_rows == 0 then
    for _, body in ipairs(tbl.bodies) do
      if #body.body > 0 then
        head_rows:insert(body.body:remove(1))
        break
      end
    end
  end

  tbl.head.rows = head_rows
  tbl.foot.rows = expand(tbl.foot.rows, width)
  return tbl
end
