import asyncio
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

import book_index_utils
from tests.support import load_test_server


class ImportScanTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.library = root / "source"
        self.other = root / "other"
        self.library.mkdir()
        self.other.mkdir()
        self.directories = [str(self.library)]
        config = {"book_directories": self.directories}
        state = patch.multiple(
            self.server, BOOKS_INDEX_FILE=str(root / "books.json"),
            CONFIG=config, _current_config=lambda: config,
        )
        state.start()
        self.addCleanup(state.stop)

    def book(self, directory, name, title):
        folder = directory / name
        folder.mkdir()
        (folder / "book.json").write_text("{}", encoding="utf-8")
        (folder / "index.json").write_text(
            json.dumps({"title": title, "chapters": 1}), encoding="utf-8",
        )
        return folder

    def scan(self):
        return asyncio.run(self.server.import_scan_config(AsyncMock()))

    def test_invalid_and_unavailable_entries_do_not_hide_valid_books(self):
        valid = self.book(self.library, "valid_data", "Valid")
        invalid = self.book(self.library, "corrupt_data", "Corrupt")
        (invalid / "index.json").write_text("{", encoding="utf-8")
        missing = self.book(self.library, "missing_data", "Missing")
        (missing / "book.json").unlink()
        self.directories.append(str(self.other / "offline"))
        result = self.scan()
        self.assertEqual(result["added"], [{"id": valid.name, "directory": str(self.library)}])
        self.assertEqual([e["title"] for e in self.server.load_books_index()], ["Valid"])
        for name in (invalid.name, missing.name, "offline"):
            self.assertTrue(any(name in error for error in result["errors"]), result)
        self.assertEqual(set(self.library.iterdir()), {valid, invalid, missing})

    def test_scan_merges_all_shelves_once_and_skips_unchanged_writes(self):
        self.directories.extend([str(self.library), str(self.other)])
        self.book(self.library, "book_data", "New")
        self.book(self.other, "book_data", "Other")
        self.book(self.library, "extra_data", "Extra")
        original = {"id": "book_data", "directory": str(self.library), "title": "Old", "rating": 5}
        untouched = {"id": "past", "directory": ".", "note": "retain"}
        self.server.save_books_index([original, untouched])
        index_path = Path(self.server.BOOKS_INDEX_FILE)
        with patch.object(book_index_utils, "write_json_atomic", wraps=book_index_utils.write_json_atomic) as write:
            first = self.scan()
            self.assertEqual(sum(call.args[0] == index_path for call in write.call_args_list), 1)
            self.assertEqual(self.scan(), first)
            self.assertEqual(sum(call.args[0] == index_path for call in write.call_args_list), 1)
        self.assertEqual(first["errors"], [])
        self.assertEqual(len(first["added"]), 3)
        entries = self.server.load_books_index()
        self.assertEqual(len(entries), 4)
        self.assertIn({**original, "title": "New"}, entries)
        self.assertIn(untouched, entries)

    def test_failed_index_commit_is_not_reported_as_a_successful_scan(self):
        self.book(self.library, "book_data", "New")
        with patch.object(book_index_utils, "write_json_atomic", side_effect=OSError("disk full")):
            with self.assertRaises(HTTPException) as error:
                self.scan()
        self.assertEqual(error.exception.status_code, 500)
        self.assertIn("disk full", error.exception.detail)
        self.assertEqual(self.server.load_books_index(), [])

    def test_scanning_a_quoted_index_alias_preserves_custom_fields_without_duplication(self):
        self.book(self.library, "book_data", "New")
        original = {"id": "book_data", "directory": f'"{self.library}"', "title": "Old", "rating": 5}
        self.server.save_books_index([original])
        self.assertEqual(len(self.scan()["added"]), 1)
        self.assertEqual(self.server.load_books_index(), [{**original, "title": "New"}])
