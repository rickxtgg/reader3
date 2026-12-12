import asyncio
import json
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import AsyncMock, patch

from book_index_utils import file_lock
from tests.support import load_test_server


class ImportTrashTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.library = root / "library"
        self.library.mkdir()
        self.book_id = "sample_data"
        self.trash = root / "trash"
        state = patch.multiple(
            self.server, BOOKS_INDEX_FILE=str(root / "books.json"), TRASH_DIR=self.trash,
            TRASH_INDEX=root / "trash.json", CONFIG={"book_directories": [str(self.library)]},
            IMPORT_JOBS={}, _book_cache=self.server.OrderedDict(),
        )
        state.start()
        self.addCleanup(state.stop)

    def publish(self, title):
        folder = self.library / self.book_id
        folder.mkdir()
        (folder / "book.json").write_text("{}", encoding="utf-8")
        (folder / "index.json").write_text(json.dumps({"title": title, "chapters": 1}), encoding="utf-8")
        future = Future()
        future.set_result({"status": "done", "book_id": self.book_id,
                           "base_dir": str(self.library), "title": title})
        self.server.IMPORT_JOBS[title] = {"status": "queued", "future": future}
        return lambda: self.server._make_import_callback(title)(future)

    def delete(self):
        request = AsyncMock()
        request.json.return_value = {"books": [{"id": self.book_id, "directory": str(self.library)}]}
        result = asyncio.run(self.server.delete_books(request))
        self.assertEqual(result["removed"], [self.book_id])
        return next(iter(self.server.load_trash_index()))

    def test_late_callback_does_not_reinsert_deleted_book(self):
        finish = self.publish("First")
        self.delete()
        finish()
        self.assertEqual(self.server.IMPORT_JOBS["First"]["status"], "skipped")
        self.assertEqual(self.server.load_books_index(), [])
        self.assertEqual(len(self.server.load_trash_index()), 1)

    def test_unreadable_published_index_keeps_upload_for_retry(self):
        finish = self.publish("First")
        upload = self.library.parent / "upload" / "sample.epub"
        upload.parent.mkdir()
        upload.write_bytes(b"original")
        job = self.server.IMPORT_JOBS["First"]
        job.update(file=str(upload), temp_input=True)
        (self.library / self.book_id / "index.json").write_text("{", encoding="utf-8")
        finish()
        self.assertEqual(job["status"], "error")
        self.assertEqual(upload.read_bytes(), b"original")
        self.assertEqual(self.server.load_books_index(), [])

    def test_late_callback_does_not_relabel_replacement(self):
        finish = self.publish("First")
        self.delete()
        self.publish("Second")()
        finish()
        self.assertEqual([item["title"] for item in self.server.load_books_index()], ["Second"])

    def test_scan_does_not_write_to_source_library(self):
        self.publish("First")
        with patch.object(self.server, "_current_config", return_value=self.server.CONFIG):
            result = asyncio.run(self.server.import_scan_config(AsyncMock()))
        self.assertEqual(result["added"], [{"id": self.book_id, "directory": str(self.library)}])
        self.assertEqual([item.name for item in self.library.iterdir()], [self.book_id])

    def test_restore_during_publication_preserves_two_top_level_books(self):
        self.publish("First")()
        key = self.delete()
        publish_lock = self.library / ".reader3-import"
        ready = Event()
        published = Event()
        move = Path.rename

        @contextmanager
        def observe_lock(path):
            if Path(path) == publish_lock:
                ready.set()
            with file_lock(path):
                yield

        def observe_move(src, dst):
            # A restore that chose its destination before taking the publication
            # lock would otherwise move the old folder inside the new book.
            ready.set()
            self.assertTrue(published.wait(10))
            return move(src, dst)

        with ThreadPoolExecutor(max_workers=1) as pool, \
                patch.object(self.server, "file_lock", observe_lock), \
                patch.object(Path, "rename", observe_move):
            with file_lock(publish_lock):
                restore = pool.submit(asyncio.run, self.server.restore_trash(key))
                self.assertTrue(ready.wait(10))
                finish = self.publish("Second")
                published.set()
            restore.result(timeout=10)
        finish()
        self.assertEqual(len(list(self.library.glob("*/book.json"))), 2)
        self.assertEqual({item["title"] for item in self.server.load_books_index()}, {"First", "Second"})
        self.assertEqual(self.server.load_trash_index(), {})
