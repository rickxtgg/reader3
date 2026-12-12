import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from tests.support import load_test_server


class DirectoryConfigTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = self.root / "config.json"
        self.index = self.root / "books.json"
        self.library = self.root / "书架 #1"
        self.other = self.root / "other"
        self.other.mkdir()
        self.directories = [str(self.library), str(self.other)]
        self.entries = []
        for directory in self.directories:
            book = Path(directory) / "same_data"
            book.mkdir(parents=True)
            (book / "book.json").write_text("{}", encoding="utf-8")
            (book / "index.json").write_text(json.dumps({"title": directory, "chapters": 1}), encoding="utf-8")
            self.entries.append({"id": book.name, "directory": directory, "title": directory, "custom": "keep"})
        self.config.write_text(json.dumps({"book_directories": self.directories}), encoding="utf-8")
        self.index.write_text(json.dumps(self.entries), encoding="utf-8")
        server = self.server
        state = patch.multiple(
            server, CONFIG_FILE=str(self.config), BOOKS_INDEX_FILE=str(self.index),
            TRASH_INDEX=self.index.parent / "trash.json",
            CONFIG={}, _config_version=None, _pending_progress={}, _book_cache=server.OrderedDict(),
            READING_PROGRESS_SAVE_INTERVAL=0, BOOK_CACHE_MAX=10, IMPORT_JOBS_MAX=500,
        )
        state.start()
        self.addCleanup(state.stop)
        server._current_config()
        self.client = TestClient(server.app, raise_server_exceptions=False)

    def remove(self, **options):
        return self.client.post("/api/config/remove-directory", json={"path": str(self.library), **options})

    def assert_unmodified(self):
        self.assertEqual(self.server.CONFIG["book_directories"], self.directories)
        self.assertEqual(self.server.load_config()["book_directories"], self.directories)
        self.assertEqual(self.server.load_books_index(), self.entries)

    def test_index_failure_keeps_directory_tag_and_entries(self):
        with patch.object(self.server, "save_books_index", side_effect=OSError("disk full")):
            result = self.remove()
        self.assertEqual(result.status_code, 500)
        self.assert_unmodified()
        self.assertIn("disk full", result.json()["detail"])

    def test_config_failure_rolls_back_only_the_index_change(self):
        write = self.server.write_json_atomic

        def fail_config(path, contents):
            if path == self.config:
                raise OSError("read only")
            write(path, contents)

        with patch.object(self.server, "write_json_atomic", fail_config):
            result = self.remove()
        self.assertEqual(result.status_code, 500)
        self.assert_unmodified()
        self.assertIn("read only", result.json()["detail"])
        backup = self.index.with_suffix(".json.bak")
        self.assertEqual(json.loads(backup.read_text("utf-8")), self.entries)

    def test_rollback_can_use_the_old_index_without_allocating_another_file(self):
        with patch.object(self.server, "write_json_atomic", side_effect=OSError("disk full")):
            result = self.remove()
        self.assertEqual(result.status_code, 500)
        self.assert_unmodified()

    def test_keep_index_never_requires_or_rewrites_the_index(self):
        before = self.index.read_bytes()
        with patch.object(self.server, "load_books_index", side_effect=OSError("unavailable")):
            response = self.remove(keep_index=True)
        self.assertEqual(response.json()["directories"], [str(self.other)])
        self.assertEqual(self.index.read_bytes(), before)
        self.assertEqual(len(self.server.scan_all_books()), 2)

    def test_invalid_payload_is_rejected_without_changes(self):
        for action in ("add", "remove"):
            url = f"/api/config/{action}-directory"
            for body in ([], {}, {"path": "  "}, {"path": None}, {"path": 42}, {"path": "a\0b"}):
                with self.subTest(action=action, body=body):
                    self.assertEqual(self.client.post(url, json=body).status_code, 400)
            self.assertEqual(self.client.post(url, content=b"invalid").status_code, 400)
        self.assertEqual(self.remove(keep_index="maybe").status_code, 400)
        self.assert_unmodified()

    def test_aliases_do_not_duplicate_or_remove_a_different_book(self):
        alias = f'& "{self.library}/."'
        response = self.client.post("/api/config/add-directory", json={"path": alias})
        self.assertEqual(response.json()["directories"], self.directories)
        response = self.remove(path=alias, keep_index="false")
        self.assertEqual(response.json()["directories"], [str(self.other)])
        self.assertEqual(self.server.load_books_index(), self.entries[1:])
        self.assertTrue((self.library / "same_data" / "book.json").is_file())

    def test_malformed_entries_do_not_hide_valid_books_or_redirect_uploads(self):
        bad = [None, [], "", "  ", "x\0y"]
        stored = bad + [str(self.library), str(self.library) + "/.", str(self.other)]
        self.server._save_config_changes({"book_directories": stored})
        self.server.save_books_index([{"id": [], "directory": str(self.library)},
                                     {"id": "bad_data", "directory": []}] + self.entries)
        self.assertEqual(self.client.get("/").status_code, 200)
        self.assertEqual(self.server.get_book_directories(), self.directories)
        self.assertEqual(len(self.server.scan_all_books()), 2)
        handle = AsyncMock(return_value={"success": True})
        with patch.object(self.server, "_handle_upload_files", handle):
            response = self.client.post("/api/import/upload-books", files={"files": ("a.epub", b"example")})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(handle.await_args.args[1], str(self.library))
        self.assertEqual(self.server.load_config()["book_directories"], stored)

    def test_invalid_import_targets_do_not_silently_redirect_uploads(self):
        for stored, status in (([None, ""], 400), ([str(self.index), str(self.other)], 500)):
            with self.subTest(directories=stored):
                self.server._save_config_changes({"book_directories": stored})
                with patch.object(self.server, "_handle_upload_files", AsyncMock()) as handle:
                    response = self.client.post("/api/import/upload-books", files={"files": ("a.epub", b"example")})
                self.assertEqual(response.status_code, status)
                self.assertIn("导入目录", response.json()["detail"])
                handle.assert_not_called()

    def test_scan_does_not_restore_directory_removed_during_enumeration(self):
        iterdir = Path.iterdir

        def enumerate_then_remove(folder):
            yield from iterdir(folder)
            if folder == self.library:
                self.assertEqual(self.remove().status_code, 200)

        with patch.object(Path, "iterdir", enumerate_then_remove):
            result = self.client.post("/api/import/scan-config", json={})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(self.server.load_books_index(), self.entries[1:])
        self.assertEqual([item["directory"] for item in result.json()["added"]], [str(self.other)])
