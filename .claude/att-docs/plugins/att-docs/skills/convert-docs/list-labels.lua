-- The label Word draws on an item of a numbered or lettered list, shared by
-- list-markers.lua, which writes labels outside tables, and flatten-tables.lua,
-- which writes them into table cells. Each filter loads this file from its own
-- folder:
--
--   package.path = pandoc.path.directory(PANDOC_SCRIPT_FILE) .. '/?.lua;' .. package.path
--   local labels = require 'list-labels'

local M = {}

-- The start of a list list-numbers.py made around a paragraph after a sub-list.
-- Word takes a start of 32767 at the most. list-numbers.py holds the same
-- number.
M.UNNUMBERED_START = 32768

-- The start of the list of empty items list-numbers.py puts after a table inside
-- a list. list-numbers.py holds the same number.
M.RESUMED_START = 65536

local ROMAN = {
  {1000, 'm'}, {900, 'cm'}, {500, 'd'}, {400, 'cd'}, {100, 'c'}, {90, 'xc'},
  {50, 'l'}, {40, 'xl'}, {10, 'x'}, {9, 'ix'}, {5, 'v'}, {4, 'iv'}, {1, 'i'},
}

local function roman(number)
  local out = ''
  for _, pair in ipairs(ROMAN) do
    while number >= pair[1] do
      out = out .. pair[2]
      number = number - pair[1]
    end
  end
  return out
end

-- Word letters a list a to z, then aa to zz, then aaa, repeating the letter.
local function letter(number)
  local index = (number - 1) % 26
  local repeats = (number - 1) // 26 + 1
  return string.rep(string.char(string.byte('a') + index), repeats)
end

-- The letter or numeral for each style drawn with something other than digits.
-- Each takes a number of 1 or more.
M.LETTERED = {
  LowerAlpha = letter,
  UpperAlpha = function(number) return letter(number):upper() end,
  LowerRoman = roman,
  UpperRoman = function(number) return roman(number):upper() end,
}

-- The label with its delimiter: `a.`, `a)` or `(a)`.
function M.marker(label, delimiter)
  if delimiter == 'OneParen' then
    return label .. ')'
  elseif delimiter == 'TwoParens' then
    return '(' .. label .. ')'
  end
  return label .. '.'
end

return M
