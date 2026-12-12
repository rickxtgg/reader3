import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi.testclient import TestClient
from tests.support import load_test_server


class TrashOperationsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.first = root / "first"
        self.second = root / "second"
        self.trash = root / "trash"
        config = root / "config.json"
        config.write_text(json.dumps({"book_directories": [str(self.first), str(self.second)]}), encoding="utf-8")
        state = patch.multiple(
            self.server, BOOKS_INDEX_FILE=str(root / "books.json"), TRASH_DIR=self.trash,
            TRASH_INDEX=root / "trash.json", CONFIG={}, CONFIG_FILE=str(config),
            _config_version=None, _pending_progress={}, READING_PROGRESS_SAVE_INTERVAL=0,
            BOOK_CACHE_MAX=10, IMPORT_JOBS_MAX=500,
            _book_cache=self.server.OrderedDict(),
        )
        state.start()
        self.addCleanup(state.stop)
        self.server._current_config()
        self.client = TestClient(self.server.app, raise_server_exceptions=False)

    def book(self, name, library=None):
        directory = library or self.first
        folder = directory / name
        folder.mkdir(parents=True)
        (folder / "book.json").write_text("{}", encoding="utf-8")
        (folder / "index.json").write_text(json.dumps({"title": name, "chapters": 1}), encoding="utf-8")
        self.server.add_to_books_index(name, str(directory), name)
        return {"id": name, "directory": str(directory)}

    def delete(self, *books):
        return self.client.post("/api/books/delete", json={"books": books})

    def backup(self):
        self.assertEqual(self.delete(self.book("example_data")).status_code, 200)
        return next(iter(self.server.load_trash_index()))

    def test_clear_rejects_an_older_list_even_if_it_used_to_be_empty(self):
        empty = self.client.get("/api/books/trash").json()
        self.backup()
        first = self.client.get("/api/books/trash").json()
        self.delete(self.book("unexpected_data"))
        for snapshot in (empty, first):
            result = self.client.post("/api/books/trash/clear", params={"revision": snapshot.get("revision", "")})
            self.assertEqual(result.status_code, 409)
            self.assertEqual(len(self.server.load_trash_index()), 2)
            self.assertTrue((self.trash / "unexpected_data" / "book.json").exists())
        fresh = self.client.get("/api/books/trash").json()
        self.assertEqual(self.client.post("/api/books/trash/clear", params={"revision": fresh["revision"]}).status_code, 200)
        self.assertFalse(self.server.load_trash_index())

    def test_restore_rejects_reused_key_after_another_tab_replaced_the_backup(self):
        key = self.backup()
        old = self.client.get("/api/books/trash").json()
        self.assertEqual(self.client.post("/api/books/trash/restore", json={"id": key}).status_code, 200)
        self.delete({"id": "example_data", "directory": str(self.first)})
        stale = self.client.post("/api/books/trash/restore", json={"id": key},
                                 params={"revision": old.get("revision", "")})
        self.assertEqual(stale.status_code, 409)
        self.assertIn(key, self.server.load_trash_index())
        self.assertFalse((self.first / "example_data").exists())

    def test_old_card_cannot_delete_a_book_republished_at_the_same_path(self):
        original = self.book("same_data")
        info, = self.server.scan_all_books()
        self.server.write_json_atomic(self.first / "same_data" / "book.json", {"revision": "second"})
        response = self.delete({**original, "revision": info.get("revision", "")})
        self.assertEqual(response.status_code, 409)
        self.assertTrue((self.first / "same_data" / "book.json").exists())
        current, = self.server.scan_all_books()
        self.assertEqual(self.delete({**original, "revision": current["revision"]}).status_code, 200)

    def test_malformed_legacy_ids_do_not_delete_a_book_per_character(self):
        self.book("x")
        response = self.client.post("/api/books/delete", json={"ids": "xyz"})
        self.assertEqual(response.status_code, 400)
        self.assertTrue((self.first / "x" / "book.json").is_file())
        self.assertEqual(self.server.load_trash_index(), {})

    def test_unqualified_duplicate_ids_never_remove_multiple_directories(self):
        first = self.book("same_data")
        second = self.book("same_data", self.second)
        response = self.client.post("/api/books/delete", json={"ids": ["same_data", "same_data"]})
        self.assertEqual(response.status_code, 409)
        self.assertTrue((self.first / "same_data").is_dir())
        self.assertTrue((self.second / "same_data").is_dir())
        response = self.delete(first, first, second)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["removed"], ["same_data", "same_data"])
        self.assertEqual(len(self.server.load_trash_index()), 2)

    def test_long_existing_names_fit_both_backup_and_restore_collision_suffixes(self):
        name = "x" * 243 + "_data"
        result = self.delete(self.book(name), self.book(name, self.second))
        self.assertTrue(result.json()["success"], result.text)
        trash = self.server.load_trash_index()
        self.assertEqual(len(trash), 2)
        for key, info in trash.items():
            root = Path(info["original_dir"])
            self.book(name, root)
            response = self.client.post("/api/books/trash/restore", json={"id": key})
            self.assertEqual(response.status_code, 200, response.text)
            restored = response.json()["id"]
            self.assertNotEqual(restored, name)
            self.assertTrue(restored.endswith("_data"))
            self.assertTrue((root / restored / "book.json").exists())
            self.assertTrue((root / name / "book.json").exists())

    def test_legacy_delete_rechecks_config_when_another_process_added_a_copy(self):
        self.book("same_data")
        self.book("same_data", self.second)
        self.server.save_books_index([])
        self.server.CONFIG["book_directories"] = [str(self.first)]
        self.server._config_version = None
        self.assertEqual(self.delete("same_data").status_code, 409)
        self.assertTrue((self.first / "same_data").is_dir())

    def test_invalid_source_index_cannot_create_an_unrestorable_backup(self):
        book = self.book("broken_data")
        (self.first / "broken_data" / "index.json").write_text("{", encoding="utf-8")
        self.assertFalse(self.delete(book).is_success)
        self.assertTrue((self.first / "broken_data" / "book.json").is_file())
        self.assertEqual(self.server.load_trash_index(), {})

    def test_deleting_a_book_with_a_quoted_directory_also_removes_its_index_record(self):
        book = self.book("quoted_data")
        self.server.save_books_index([{**book, "directory": f'"{self.first}"'}])
        self.assertEqual(self.delete(book).status_code, 200)
        self.assertEqual(self.server.load_books_index(), [])

    def test_reregistering_aliases_preserves_extra_fields_and_other_shelves(self):
        book = self.book("same_data")
        other = self.book("same_data", self.second)
        entries = [{**book, "directory": f'"{self.first}"', "rating": 5},
                   {**book, "note": "mine", "rating": 4}, {**other, "rating": 3}]
        self.server.save_books_index(entries)
        self.server.add_to_books_index("same_data", str(self.first), "new")
        self.assertEqual(self.server.load_books_index(), [
            {**book, "title": "new", "rating": 5, "note": "mine"}, entries[-1],
        ])

    def test_restoring_a_conflicting_book_keeps_its_own_custom_index_fields(self):
        book = self.book("same_data")
        self.server.save_books_index([{**book, "rating": 5, "note": "archived"}])
        self.assertEqual(self.delete(book).status_code, 200)
        key, = self.server.load_trash_index()
        replacement = self.book("same_data")
        self.server.save_books_index([{**replacement, "rating": 2}])
        result = self.client.post("/api/books/trash/restore", json={"id": key})
        self.assertEqual(result.status_code, 200)
        restored, current = self.server.load_books_index()
        self.assertEqual(restored["id"], result.json()["id"])
        self.assertEqual((restored["rating"], restored["note"]), (5, "archived"))
        self.assertEqual(current, {**replacement, "rating": 2})

    @unittest.skipUnless(os.name == "nt", "Windows 目录名不区分大小写")
    def test_windows_mixed_case_alias_is_one_card_and_deletes_the_correct_index(self):
        original = self.book("Mixed_data")
        self.server.save_books_index([{**original, "id": "MIXED_DATA", "rating": 4}])
        cards = self.server.scan_all_books()
        self.assertEqual([book["id"] for book in cards], ["Mixed_data"])
        self.assertEqual(self.delete({**original, "id": "mixed_data"}).status_code, 200)
        self.assertEqual(self.server.load_books_index(), [])
        info, = self.server.load_trash_index().values()
        self.assertEqual(info["id"], "Mixed_data")

    @unittest.skipUnless(os.name == "nt", "Windows 目录名不区分大小写")
    def test_windows_uppercase_suffix_survives_index_rebuild_and_restore(self):
        original = self.book("Mixed_DATA")
        self.server.save_books_index([])
        self.assertEqual([item["id"] for item in self.server.scan_all_books()], ["Mixed_DATA"])
        scan = self.client.post("/api/import/scan-config", json={})
        self.assertEqual(scan.json()["added"], [original])
        self.assertEqual(self.delete(original).status_code, 200)
        key, = self.server.load_trash_index()
        self.book("Mixed_DATA")
        result = self.client.post("/api/books/trash/restore", json={"id": key})
        self.assertEqual(result.json()["id"], "Mixed_restored_data")

    def test_missing_backup_folder_cannot_be_reused_by_a_different_shelf(self):
        old_key = self.backup()
        (self.trash / "example_data").rename(self.trash / "offline")
        self.assertEqual(self.delete(self.book("example_data", self.second)).status_code, 200)
        result = self.client.post("/api/books/trash/restore", json={"id": old_key})
        self.assertEqual(result.status_code, 404)
        self.assertFalse((self.first / "example_data").exists())
        self.assertEqual(len(self.server.load_trash_index()), 2)

    def test_replaced_trash_folder_is_not_restored_or_cleared_as_the_original(self):
        key = self.backup()
        original = self.trash / "example_data"
        original.rename(self.trash / "moved")
        original.mkdir()
        (original / "book.json").write_text("{}", encoding="utf-8")
        (original / "index.json").write_text('{"title": "Other", "chapters": 1}', encoding="utf-8")
        self.assertFalse(self.client.post("/api/books/trash/restore", json={"id": key}).is_success)
        self.assertFalse(self.client.post("/api/books/trash/clear").is_success)
        self.assertTrue((original / "book.json").is_file())
        self.assertIn(key, self.server.load_trash_index())

    def test_same_device_rename_denied_never_falls_back_to_partial_copy_and_delete(self):
        book = self.book("locked_data")
        original = self.first / "locked_data"
        rename = os.rename
        remove = self.server.shutil.rmtree

        def fail_rename(src, dst, *args, **kwargs):
            if Path(src) == original:
                raise PermissionError("locked")
            return rename(src, dst, *args, **kwargs)

        def partial_delete(path, *args, **kwargs):
            if Path(path) == original:
                (original / "book.json").unlink()
                raise PermissionError("locked")
            return remove(path, *args, **kwargs)

        with patch.object(os, "rename", fail_rename), patch.object(Path, "rename", fail_rename), \
                patch.object(self.server.shutil, "rmtree", partial_delete):
            self.assertEqual(self.delete(book).status_code, 500)
        self.assertTrue((original / "book.json").is_file())
        self.assertFalse((self.trash / original.name).exists())
        self.assertEqual(self.server.load_trash_index(), {})

    def test_cross_volume_transfer_checks_images_and_rolls_back_both_indexes(self):
        book = self.book("large_data")
        original = self.first / "large_data"
        (original / "images").mkdir()
        image = original / "images" / "cover.png"
        image.write_bytes(b"original")
        copy = self.server.shutil.copytree

        def damaged_copy(src, dst, *args, **kwargs):
            result = copy(src, dst, *args, **kwargs)
            if Path(src) == original:
                (Path(dst) / "images" / "cover.png").write_bytes(b"modified")
            return result

        with patch.object(self.server, "_same_volume", return_value=False):
            with patch.object(self.server.shutil, "copytree", damaged_copy):
                result = self.delete(book)
            self.assertEqual(result.status_code, 500)
            self.assertIn("cover.png", result.json()["detail"])
            self.assertEqual(image.read_bytes(), b"original")
            self.assertEqual(self.server.load_trash_index(), {})
            self.assertEqual(list(self.trash.iterdir()), [])
            self.assertEqual(len(self.server.load_books_index()), 1)

            with patch.object(self.server, "save_books_index", side_effect=OSError("disk full")):
                self.assertEqual(self.delete(book).status_code, 500)
            self.assertEqual(image.read_bytes(), b"original")
            self.assertEqual(list(self.trash.iterdir()), [])

            self.assertEqual(self.delete(book).status_code, 200)
            key, = self.server.load_trash_index()
            with patch.object(self.server, "save_trash_index", side_effect=OSError("disk full")):
                result = self.client.post("/api/books/trash/restore", json={"id": key})
                self.assertEqual(result.status_code, 500)
            self.assertFalse(original.exists())
            self.assertEqual(self.server.load_books_index(), [])
            self.assertIn(key, self.server.load_trash_index())
            self.assertEqual(self.client.post("/api/books/trash/restore", json={"id": key}).status_code, 200)
            self.assertEqual(image.read_bytes(), b"original")
            self.assertEqual(list(self.trash.iterdir()), [])
            self.assertEqual(list(self.first.glob(".reader3-moved-*")), [])
            self.assertEqual(list(self.first.glob(".reader3-transfer-*")), [])

    def test_batch_reports_missing_and_locked_items_and_continues(self):
        locked = self.book("locked_data")
        good = self.book("good_data")
        another = self.book("another_data")
        move = Path.rename

        def move_unlocked(src, dst):
            if Path(src).name == "locked_data":
                raise PermissionError("read only")
            return move(src, dst)

        with patch.object(Path, "rename", move_unlocked):
            result = self.delete(good, locked, "gone_data", another)
        self.assertEqual(result.status_code, 200)
        data = result.json()
        self.assertFalse(data["success"])
        self.assertEqual(data["removed"], ["good_data", "another_data"])
        self.assertEqual(len(data["errors"]), 2)
        self.assertIn("locked_data", " ".join(data["errors"]))
        self.assertIn("gone_data", " ".join(data["errors"]))
        self.assertEqual([item["id"] for item in self.server.load_books_index()], ["locked_data"])
        self.assertEqual(len(self.server.load_trash_index()), 2)
        self.assertEqual(self.delete("gone_data").status_code, 404)

    def test_clear_only_removes_listed_backups(self):
        self.backup()
        unrelated = self.trash / "unlisted"
        unrelated.mkdir()
        (unrelated / "document.txt").write_bytes(b"keep")
        self.assertEqual(self.client.post("/api/books/trash/clear").status_code, 200)
        self.assertFalse((self.trash / "example_data").exists())
        self.assertTrue((unrelated / "document.txt").is_file())

    def test_readonly_trash_index_prevents_irreversible_cleanup(self):
        key = self.backup()
        with patch.object(self.server, "save_trash_index", side_effect=PermissionError("read only")):
            response = self.client.post("/api/books/trash/clear")
        self.assertEqual(response.status_code, 500)
        self.assertTrue((self.trash / "example_data" / "book.json").is_file())
        self.assertIn(key, self.server.load_trash_index())

    def test_incomplete_backup_is_preserved_and_not_registered(self):
        key = self.backup()
        (self.trash / "example_data" / "book.json").unlink()
        response = self.client.post("/api/books/trash/restore", json={"id": key})
        self.assertEqual(response.status_code, 409)
        self.assertIn(key, self.server.load_trash_index())
        self.assertEqual(self.server.load_books_index(), [])

    def test_failed_restore_never_backs_up_the_uncommitted_shelf_entry(self):
        key = self.backup()
        with patch.object(self.server, "save_trash_index", side_effect=OSError("full")):
            result = self.client.post("/api/books/trash/restore", json={"id": key})
        self.assertEqual(result.status_code, 500)
        self.assertEqual(self.server.load_books_index(), [])
        Path(self.server.BOOKS_INDEX_FILE).write_text("{", encoding="utf-8")
        self.assertEqual(self.server.load_books_index(), [])
        self.assertIn(key, self.server.load_trash_index())

    def test_full_disk_during_restore_reuses_the_prepared_index_backup(self):
        key = self.backup()
        with patch.object(self.server, "write_json_atomic", side_effect=OSError("full")), \
                patch.object(self.server, "save_books_index", side_effect=OSError("full")):
            result = self.client.post("/api/books/trash/restore", json={"id": key})
        self.assertEqual(result.status_code, 500)
        self.assertEqual(self.server.load_books_index(), [])
        self.assertIn(key, self.server.load_trash_index())
        self.assertTrue((self.trash / "example_data" / "book.json").is_file())

    def test_failed_restore_on_a_fresh_shelf_leaves_no_new_index(self):
        key = self.backup()
        index_file = self.first / "new-index.json"
        with patch.object(self.server, "BOOKS_INDEX_FILE", str(index_file)), \
                patch.object(self.server, "write_json_atomic", side_effect=OSError("full")):
            result = self.client.post("/api/books/trash/restore", json={"id": key})
        self.assertEqual(result.status_code, 500)
        self.assertFalse(index_file.exists())
        self.assertIn(key, self.server.load_trash_index())
        self.assertTrue((self.trash / "example_data" / "book.json").is_file())

    def test_conflicting_restore_returns_a_scannable_folder(self):
        key = self.backup()
        self.book("example_data")
        response = self.client.post("/api/books/trash/restore", json={"id": key})
        self.assertEqual(response.status_code, 200)
        self.server.save_books_index([])
        self.assertEqual(len(self.server.scan_all_books()), 2)
        restored = response.json()["id"]
        self.assertNotEqual(restored, "example_data")
        self.assertTrue((self.first / restored / "book.json").is_file())
