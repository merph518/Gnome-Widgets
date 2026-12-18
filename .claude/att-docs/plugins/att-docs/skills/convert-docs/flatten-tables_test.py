#!/usr/bin/env python3
"""Cases for flatten-tables.lua: a Word table nested inside a table cell."""
from __future__ import annotations

import importlib.util
import pathlib
import shutil
import subprocess
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
FILTERS = [HERE / "drop-images.lua", HERE / "flatten-tables.lua", HERE / "list-markers.lua"]

# The Word file builders the list-numbers cases already use.
SPEC = importlib.util.spec_from_file_location("list_numbers_test", HERE / "list-numbers_test.py")
WORD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORD)


def cell(*paragraphs, merge=None):
    """A table cell; merge is "restart" or "continue" for a cell Word merges down rows."""
    props = "" if merge is None else f'<w:tcPr><w:vMerge w:val="{merge}"/></w:tcPr>'
    return f'<w:tc>{props}{"".join(paragraphs)}</w:tc>'


def merged():
    """The cell under a merge, which Word stores empty."""
    return cell(WORD.para(""), merge="continue")


def table(*rows):
    """A table; Pandoc takes its column count from the grid."""
    grid = '<w:gridCol w:w="2000"/>' * len(rows[0])
    body = "".join(f'<w:tr>{"".join(cells)}</w:tr>' for cells in rows)
    return f"<w:tbl><w:tblGrid>{grid}</w:tblGrid>{body}</w:tbl>"


def texts(*values):
    return [cell(WORD.para(value)) for value in values]


# The shape of the approver tables in the save approval documents: a one-column
# outer table whose cell holds the table's title and then the table itself.
APPROVERS = table(
    texts("If the submitter is:", "Approver 1 will be:", "Approver 2 will be:"),
    [cell(WORD.para("Caseworker"), merge="restart"), *texts("Unit Approver", "Case Manager")],
    [merged(), *texts("Approver selected in Staff Search", "N/A")],
    texts("Case Manager", "Unit Approver of Case Manager", "N/A"),
)


def convert(source: pathlib.Path) -> list[str]:
    """The lines convert.sh's Pandoc call writes, blank lines dropped."""
    command = ["pandoc", "-f", "docx", "-t", "gfm-raw_html-raw_attribute",
               "--columns=100", "--wrap=auto"]
    command += [f"--lua-filter={path}" for path in FILTERS] + [str(source)]
    out = subprocess.run(command, capture_output=True, text=True, check=True).stdout
    return [line for line in out.splitlines() if line.strip()]


@unittest.skipUnless(shutil.which("pandoc"), "pandoc is not installed")
class NestedTableTest(unittest.TestCase):
    def setUp(self):
        self.work = pathlib.Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.work)

    def word(self, *body) -> list[str]:
        source = self.work / "in.docx"
        WORD.docx(source, body, [])
        return convert(source)

    def test_each_row_of_a_nested_table_is_a_line_of_the_cell(self):
        outer = table([cell(WORD.para("TABLE 1: Approvers"), APPROVERS)])
        self.assertEqual(self.word(outer), [
            "| TABLE 1: Approvers<br>"
            "If the submitter is:; Approver 1 will be:; Approver 2 will be:<br>"
            "Caseworker; Unit Approver; Case Manager<br>"
            "Approver selected in Staff Search; N/A<br>"
            "Case Manager; Unit Approver of Case Manager; N/A |",
            "|----|",
        ])

    def test_a_cell_merged_down_rows_is_given_once_in_its_first_row(self):
        lines = self.word(table([cell(APPROVERS)]))
        rows = lines[0].removeprefix("| ").removesuffix(" |").split("<br>")
        self.assertEqual(rows[1:3], [
            "Caseworker; Unit Approver; Case Manager",
            "Approver selected in Staff Search; N/A",
        ])
        self.assertEqual(sum(row.count("Caseworker") for row in rows), 1)

    def test_text_after_a_nested_table_starts_a_line_of_its_own(self):
        inner = table(texts("Code", "Meaning"), texts("PROC", "Processed"))
        outer = table([cell(WORD.para("Statuses:"), inner, WORD.para("See rule 3."))])
        self.assertEqual(self.word(outer)[0],
                         "| Statuses:<br>Code; Meaning<br>PROC; Processed<br>See rule 3. |")

    def test_the_other_cells_of_the_outer_table_stay_as_they_were(self):
        outer = table(texts("Name", "Rule"),
                      [cell(WORD.para("Approvers")), cell(WORD.para("one"), WORD.para("two"))])
        self.assertEqual(self.word(outer), [
            "| Name      | Rule     |", "|-----------|----------|", "| Approvers | one; two |",
        ])


def numbered(num_id, text=""):
    """A paragraph Word numbers; with no text, Word draws only the number."""
    run = f"<w:r><w:t>{text}</w:t></w:r>" if text else ""
    return (f'<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="{num_id}"/>'
            f"</w:numPr></w:pPr>{run}</w:p>")


# One list definition per number format the cases use: 1 digits, 2 letters
# closed by a parenthesis, 3 digits from 5, 4 upper roman in parentheses, 5 a
# level Word draws no number on, 6 letters from 0.
NUMBERING = [
    WORD.abstract(1, WORD.level(0)),
    WORD.abstract(2, WORD.level(0, "lowerLetter", "%1)")),
    WORD.abstract(3, WORD.level(0, start=5)),
    WORD.abstract(4, WORD.level(0, "upperRoman", "(%1)")),
    WORD.abstract(5, WORD.level(0, "none", "")),
    WORD.abstract(6, WORD.level(0, "lowerLetter", start=0)),
    *(WORD.num(n, n) for n in range(1, 7)),
]


@unittest.skipUnless(shutil.which("pandoc"), "pandoc is not installed")
class NumberedCellTest(unittest.TestCase):
    """A cell holding a list Word numbers keeps the number Word draws. The
    writer escapes a number that opens a cell, as it does one typed there."""

    def setUp(self):
        self.work = pathlib.Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.work)

    def rows(self, *rows) -> list[str]:
        source = self.work / "in.docx"
        WORD.docx(source, [table(texts("Item #", "Name"), *rows)], NUMBERING)
        return convert(source)[2:]

    def test_an_empty_numbered_cell_is_its_number_counting_on_down_the_rows(self):
        self.assertEqual(self.rows([cell(numbered(1)), cell(WORD.para("Alpha"))],
                                   [cell(numbered(1)), cell(WORD.para("Beta"))]),
                         ["| 1\\.     | Alpha |", "| 2\\.     | Beta  |"])

    def test_a_numbered_item_with_text_opens_with_its_number(self):
        self.assertEqual(self.rows([cell(numbered(1, "Check the date")), cell(WORD.para("x"))]),
                         ["| 1\\. Check the date | x    |"])

    def test_a_list_that_starts_past_one_keeps_its_start(self):
        self.assertEqual(self.rows([cell(numbered(3)), cell(WORD.para("x"))],
                                   [cell(numbered(3)), cell(WORD.para("y"))]),
                         ["| 5\\.     | x    |", "| 6\\.     | y    |"])

    def test_letters_and_roman_numerals_keep_their_style_and_delimiter(self):
        self.assertEqual(self.rows([cell(numbered(2, "one"), numbered(2, "two")),
                                    cell(numbered(4, "first"))]),
                         ["| a\\) one; b) two | \\(I\\) first |"])

    def test_a_level_drawn_without_a_number_gets_no_label(self):
        self.assertEqual(self.rows([cell(numbered(5, "plain")), cell(WORD.para("x"))]),
                         ["| plain   | x    |"])

    def test_letters_from_zero_fall_back_to_the_digit(self):
        self.assertEqual(self.rows([cell(numbered(6, "zero")), cell(WORD.para("x"))]),
                         ["| 0\\. zero | x    |"])


if __name__ == "__main__":
    unittest.main()
