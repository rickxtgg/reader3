import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from book_index_utils import load_books_index, save_books_index
from tests.support import load_test_server


class LibraryStateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.library = root / "library"
        self.library.mkdir()
        self.trash = root / "trash"
        self.shelf_index = root / "shelf.json"
        patcher = patch.multiple(
            self.server, BOOKS_INDEX_FILE=str(self.shelf_index), TRASH_DIR=self.trash,
            TRASH_INDEX=root / "trash.json", CONFIG={"book_directories": [str(self.library)]},
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        self.book_id = "example_data"

    def make_book(self, title):
        book = self.library / self.book_id
        book.mkdir()
        (book / "index.json").write_text(json.dumps({"title": title, "chapters": 1}), encoding="utf-8")
        (book / "book.json").write_text("{}", encoding="utf-8")
        self.server.add_to_books_index(self.book_id, str(self.library), title)
        return book

    def delete_book(self):
        request = AsyncMock()
        request.json.return_value = {"books": [{"directory": str(self.library), "id": self.book_id}]}
        return asyncio.run(self.server.delete_books(request))

    def test_two_deletions_of_same_path_restore_both_versions(self):
        for title in ["First", "Second"]:
            self.make_book(title)
            self.assertEqual(self.delete_book()["removed"], [self.book_id])
        trash = asyncio.run(self.server.list_trash())["items"]
        self.assertEqual([item["title"] for item in trash], ["First", "Second"])
        self.assertEqual(len({item["folder"] for item in trash}), 2)
        for item in trash:
            asyncio.run(self.server.restore_trash(item["key"]))
        self.assertEqual(self.server.load_trash_index(), {})
        books = self.server.scan_all_books()
        self.assertEqual({book["title"] for book in books}, {"First", "Second"})

    def test_failed_delete_leaves_book_at_original_path(self):
        book = self.make_book("Original")
        with patch.object(self.server, "save_books_index", side_effect=OSError("full")):
            with self.assertRaises(HTTPException):
                self.delete_book()
        self.assertTrue((book / "book.json").is_file())
        self.assertEqual(self.server.load_trash_index(), {})
        self.assertEqual(self.server.load_books_index()[0]["title"], "Original")

    def test_failed_restore_keeps_book_recoverable(self):
        self.make_book("Original")
        self.delete_book()
        key, info = next(iter(self.server.load_trash_index().items()))
        with patch.object(self.server, "save_trash_index", side_effect=OSError("full")):
            with self.assertRaises(HTTPException):
                asyncio.run(self.server.restore_trash(key))
        self.assertTrue((self.trash / info["folder"]).is_dir())
        self.assertIn(key, self.server.load_trash_index())
        self.assertEqual(self.server.load_books_index(), [])
        asyncio.run(self.server.restore_trash(key))

    def test_partial_clear_keeps_failed_record(self):
        for title in ["First", "Second"]:
            self.make_book(title)
            self.delete_book()
        locked = self.trash / self.book_id
        remove = self.server.shutil.rmtree

        def remove_except_locked(path):
            if path == locked:
                raise PermissionError("locked")
            remove(path)

        with patch.object(self.server.shutil, "rmtree", side_effect=remove_except_locked):
            with self.assertRaises(HTTPException):
                asyncio.run(self.server.clear_trash())
        remaining = list(self.server.load_trash_index().values())
        self.assertEqual([item["title"] for item in remaining], ["First"])
        self.assertTrue(locked.is_dir())

    def test_invalid_index_recovers_backup_and_failed_write_preserves_index(self):
        entries = [{"id": self.book_id, "directory": str(self.library)}]
        save_books_index(self.shelf_index, entries)
        save_books_index(self.shelf_index, entries)
        self.shelf_index.write_text("{}", encoding="utf-8")
        self.assertEqual(load_books_index(self.shelf_index), entries)
        with self.assertRaises(TypeError):
            save_books_index(self.shelf_index, [{"id": object()}])
        self.assertEqual(load_books_index(self.shelf_index), entries)

    def test_invalid_book_metadata_does_not_hide_other_books(self):
        book = self.make_book("Original")
        (book / "index.json").write_text('{"authors": []}', encoding="utf-8")
        self.book_id = "other_data"
        self.make_book("Readable")
        self.assertEqual([item["title"] for item in self.server.scan_all_books()], ["Readable"])
