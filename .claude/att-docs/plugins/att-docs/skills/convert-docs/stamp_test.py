#!/usr/bin/env python3
"""Cases for stamp.clean: what it takes off Pandoc's output."""
from __future__ import annotations

import importlib.util
import pathlib
import sys
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
SPEC = importlib.util.spec_from_file_location("stamp", HERE / "stamp.py")
STAMP = importlib.util.module_from_spec(SPEC)
# Its dataclasses look their module up by name while the module loads.
sys.modules["stamp"] = STAMP
SPEC.loader.exec_module(STAMP)


class BulletGlyphTest(unittest.TestCase):
    def test_a_glyph_a_slide_drew_goes(self):
        self.assertEqual(STAMP.clean("- • First point\n"), "- First point\n")
        self.assertEqual(STAMP.clean("- o Second point\n"), "- Second point\n")

    def test_a_word_opening_with_o_keeps_its_o(self):
        text = "1.  open the To-Do Detail window\n- one row for each child\n- only this\n"
        self.assertEqual(STAMP.clean(text), text)

    def test_a_bare_o_or_one_before_a_tab_goes(self):
        self.assertEqual(STAMP.clean("text\n- o\n- next\n"), "text\n-\n- next\n")
        self.assertEqual(STAMP.clean("- o\tThird point\n"), "- Third point\n")

    def test_of_and_or_keep_their_o(self):
        text = "- of the stage\n- or the case\n"
        self.assertEqual(STAMP.clean(text), text)


class PagesLineTest(unittest.TestCase):
    def layout(self, **kept):
        return STAMP.pages.Layout(
            10, [], "as LibreOffice lays the document out", **kept)

    def test_a_plain_layout_names_its_source(self):
        self.assertEqual(STAMP.pages_line(self.layout(), []),
                         "- Pages: 10, as LibreOffice lays the document out")

    def test_a_disagreement_is_named(self):
        self.assertEqual(
            STAMP.pages_line(self.layout(marked=6, stored=10), []),
            "- Pages: 10, as LibreOffice lays the document out"
            " (Word's last layout marked 6, its stored count says 10)")

    def test_the_disagreement_comes_before_the_missed_pages(self):
        self.assertEqual(
            STAMP.pages_line(self.layout(marked=6, stored=10), [4]),
            "- Pages: 10, as LibreOffice lays the document out"
            " (Word's last layout marked 6, its stored count says 10),"
            " no marker for page 4, whose opening text was not found")

    def test_an_unread_picture_is_named_beside_the_missed_pages(self):
        self.assertEqual(
            STAMP.pages_line(self.layout(), [4], unread=1),
            "- Pages: 10, as LibreOffice lays the document out,"
            " no marker for page 4, whose opening text was not found,"
            " and the document holds a picture whose text was not read,"
            " which may be where it opens")

    def test_an_unread_picture_with_every_page_found_says_nothing(self):
        self.assertEqual(STAMP.pages_line(self.layout(), [], unread=1),
                         "- Pages: 10, as LibreOffice lays the document out")


if __name__ == "__main__":
    unittest.main()


class IdentityLinesTest(unittest.TestCase):
    ID = "3F2504E0-4F89-11D3-9A0C-0305E82C3301"
    PATHS = {"A.txt": "/sites/Docs/Lib/A.txt"}

    def block(self, identity):
        return STAMP.provenance(
            "text\n", [pathlib.Path("A.txt")], "2026-12-01 10:00Z",
            sharepoint=self.PATHS, host="https://example.test", identity=identity,
        ).split("\n")

    def test_a_recorded_id_and_label_follow_the_sharepoint_line(self):
        lines = self.block({"A.txt": (self.ID, "8.0")})
        at = next(i for i, line in enumerate(lines) if line.startswith("- SharePoint: "))
        self.assertEqual(lines[at + 1:at + 3], [
            "- UniqueId: 3f2504e0-4f89-11d3-9a0c-0305e82c3301", "- SharePoint version: 8.0",
        ])

    def test_a_source_with_neither_gets_the_block_it_always_did(self):
        self.assertEqual(self.block(None), self.block({}))
        self.assertEqual(self.block(None), self.block({"A.txt": (None, None)}))
        self.assertFalse([line for line in self.block(None) if "UniqueId" in line
                          or "SharePoint version" in line])

    def test_one_recorded_value_writes_one_line(self):
        lines = self.block({"A.txt": (None, "2.1")})
        self.assertIn("- SharePoint version: 2.1", lines)
        self.assertFalse([line for line in lines if line.startswith("- UniqueId")])
        self.assertEqual(STAMP.identity_lines(self.ID, None),
                         ["- UniqueId: 3f2504e0-4f89-11d3-9a0c-0305e82c3301"])
        self.assertEqual(STAMP.identity_lines(None, "2.1"), ["- SharePoint version: 2.1"])

    def test_a_value_a_reader_would_skip_is_left_out(self):
        self.assertEqual(STAMP.identity_lines("{not-a-guid}", "draft"), [])

    def test_a_source_with_no_sharepoint_line_gets_no_identity(self):
        lines = STAMP.provenance("text\n", [pathlib.Path("A.txt")], "2026-12-01",
                                 identity={"A.txt": (self.ID, "8.0")})
        self.assertNotIn("UniqueId", lines)
