import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from urllib.parse import parse_qsl, urlsplit

from bs4 import BeautifulSoup
from fastapi.testclient import TestClient

from tests.support import load_test_server


class ReadingPositionTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.first = self.root / "甲 # 书架"
        self.other = self.root / "乙"
        self.book_id = "book_data"
        self.query = {"book_id": self.book_id, "directory": str(self.first)}
        self.server = server = load_test_server()
        config = {
            "book_directories": [str(self.first), str(self.other)],
            "reading_progress_save_interval": 0,
        }
        server.write_json_atomic(self.root / "config.json", config)
        settings = patch.multiple(
            server, CONFIG_FILE=str(self.root / "config.json"), CONFIG={},
            BOOKS_INDEX_FILE=str(self.root / "books_index.json"), _config_version=None,
            TRASH_DIR=self.root / "trash", TRASH_INDEX=self.root / "trash.json",
            _book_cache=server.OrderedDict(), _pending_progress={}, _progress_timer=None,
            _last_reading_progress_save=0, READING_PROGRESS_SAVE_INTERVAL=0,
            BOOK_CACHE_MAX=10, IMPORT_JOBS_MAX=500,
        )
        settings.start()
        self.addCleanup(settings.stop)
        server._current_config()
        self.client = TestClient(server.app)
        self.publish(self.first, ["a.xhtml", "b.xhtml"])

    def publish(self, directory, hrefs):
        book = directory / self.book_id
        book.mkdir(parents=True, exist_ok=True)
        self.server.write_json_atomic(book / "index.json", {"title": "试读", "chapters": len(hrefs)})
        self.server.write_json_atomic(book / "book.json", {
            "metadata": {"title": "试读", "language": "zh"},
            "spine": [{"id": str(i), "href": href, "title": href, "content": "<p>读</p>",
                       "text": "读", "order": i} for i, href in enumerate(hrefs)],
        })

    def progress(self, directory=None):
        return self.client.get("/api/progress", params={
            **self.query, "directory": str(directory or self.first),
        }).json()

    def test_retrying_the_same_position_does_not_make_it_the_latest_device(self):
        positions = self.server.reading_positions
        path = self.root / "positions.json"
        first = positions.Update(**self.query, progress_key="key", chapter_index=0, chapter_href="a.xhtml",
                                 scroll=0.2, read_at=100, device_id="a" * 32, device_type="desktop")
        second = first.model_copy(update={"device_id": "b" * 32, "device_type": "phone", "scroll": 0.6})
        for update in (first, second, first):
            positions.save(path, "key", update, 0, "rev")
        (_, latest), = positions.latest(path, "c" * 32)
        self.assertEqual(latest.device_id, second.device_id)
        self.assertEqual(latest.scroll, 0.6)

    def test_shelf_displays_listening_position_and_opens_the_right_copy(self):
        self.book_id = "听 & # 100%_data"
        for shelf in (self.first, self.other):
            self.publish(shelf, ["one.xhtml"])
        self.server.set_reading_progress(self.book_id, 0, 0, str(self.first), "one.xhtml")
        page = BeautifulSoup(self.client.get("/").text, "html.parser")
        self.assertEqual(len(page.select(".listen-link")), 1)
        listen = page.select_one(".book-data .listen-link")
        card = listen.find_parent("article")
        self.assertEqual(card.select_one(".audio-meta").get_text(strip=True), "听至第 1 节 · 第 1 段")
        self.assertIn("听至第 1 节 · 第 1 段", card.select_one(".book-data").text)
        self.assertNotIn("100%", card.text)
        self.assertNotIn("字数", card.text)
        self.assertEqual(listen.get_text(strip=True), "继续听")
        self.assertNotIn("listen=", card.select_one(".resume-link")["href"])
        self.assertNotIn("listen=", card.select_one(".btn")["href"])
        reader = self.client.get(listen["href"])
        self.assertEqual(reader.status_code, 200)
        self.assertEqual(dict(reader.url.params), {
            "dir": str(self.first), "resume": "1", "para": "0", "listen": "1",
        })
        main = BeautifulSoup(reader.text, "html.parser").select_one("#main")
        self.assertEqual(main["data-book-id"], self.book_id)
        self.assertEqual(main["data-book-dir"], str(self.first))

    def test_paired_listening_link_keeps_public_directory_and_zero_based_indices(self):
        import lan
        self.server.set_reading_progress(self.book_id, 1, 5, str(self.first), "b.xhtml")
        app = lan.create_app(lan.private_interface("192.168.1.3/24"))
        desktop = TestClient(app, base_url="http://127.0.0.1:8124", client=("127.0.0.1", 50000))
        self.addCleanup(desktop.close)
        phone = TestClient(app, base_url="http://192.168.1.3:8124", client=("192.168.1.5", 50000))
        self.addCleanup(phone.close)
        pin = BeautifulSoup(desktop.get("/").text, "html.parser").select_one(".pin").text
        page = phone.post("/pair", data={"code": pin}, headers={"origin": "http://192.168.1.3:8124"})
        shelf = BeautifulSoup(page.text, "html.parser")
        self.assertEqual(shelf.select_one(".audio-meta").get_text(strip=True), "听至第 2 节 · 第 6 段")
        reader = phone.get(shelf.select_one(".listen-link")["href"])
        self.assertEqual(reader.status_code, 200)
        self.assertEqual(reader.url.path, "/read/book_data/1")
        key = shelf.select_one(".resume-link")["data-progress-key"]
        self.assertNotEqual(key, str(self.first))
        self.assertEqual(dict(reader.url.params), {
            "dir": key, "resume": "1", "para": "5", "listen": "1",
        })

    def test_reordered_chapter_resumes_by_file_and_removed_chapter_is_hidden(self):
        save = {**self.query, "chapter_index": 1, "paragraph_index": 3}
        self.assertEqual(self.client.post("/api/progress", json=save).status_code, 200)
        self.publish(self.first, ["b.xhtml", "a.xhtml"])
        self.assertEqual(self.progress(), {"chapter_index": 0, "paragraph_index": 3})
        info, = self.server.scan_all_books()
        self.assertEqual(info["progress_detail"]["chapter_title"], "b.xhtml")
        self.assertEqual(info["progress_percent"], 50)
        card = BeautifulSoup(self.client.get("/").text, "html.parser")
        self.assertEqual(urlsplit(card.select_one(".listen-link")["href"]).path, "/read/book_data/0")

        self.publish(self.first, ["a.xhtml"])
        self.assertEqual(self.progress(), {})
        info, = self.server.scan_all_books()
        self.assertIsNone(info["progress_percent"])
        self.assertIsNone(BeautifulSoup(self.client.get("/").text, "html.parser").select_one(".listen-link"))
        self.assertEqual(self.client.post("/api/progress", json=save).status_code, 400)
        stale = {**save, "chapter_index": 0, "chapter_href": "b.xhtml"}
        self.assertEqual(self.client.post("/api/progress", json=stale).status_code, 409)
        self.publish(self.first, ["a.xhtml", "b.xhtml"])
        self.assertEqual(self.progress(), {"chapter_index": 1, "paragraph_index": 3})

    @unittest.skipUnless(os.name == "nt", "Windows 大小写不敏感文件系统")
    def test_book_name_case_does_not_fork_cache_or_progress_keys(self):
        alternate = self.book_id.upper()
        query = {**self.query, "book_id": alternate}
        payload = {**query, "chapter_index": 1, "paragraph_index": 5}
        self.assertEqual(self.client.post("/api/progress", json=payload).status_code, 200)
        self.assertEqual(self.progress(), {"chapter_index": 1, "paragraph_index": 5})
        self.assertEqual(self.client.get("/api/progress", params=query).json(), self.progress())
        page = self.client.get("/read/" + alternate + "/1", params={"dir": str(self.first)})
        main = BeautifulSoup(page.text, "html.parser").select_one("#main")
        self.assertEqual(main["data-book-id"], self.book_id)
        self.assertEqual(main["data-progress-key"], self.server.scan_all_books()[0]["progress_key"])
        self.assertEqual(len(self.server._book_cache), 1)

    def test_shelf_token_detects_external_index_writes_and_matches_rendered_cards(self):
        def token():
            return self.client.get("/api/import/jobs").json()["library_revision"]
        before = token()
        self.server.add_to_books_index(self.book_id, str(self.first), "试读")
        indexed = token()
        self.assertNotEqual(before, indexed)
        self.assertLessEqual(indexed, 2**53 - 1)
        self.assertEqual(token(), indexed)
        card = BeautifulSoup(self.client.get("/").text, "html.parser").select_one("#book-cards")
        self.assertEqual(int(card["data-library-revision"]), indexed)
        self.server.save_books_index([])
        self.assertNotEqual(token(), indexed)

    def test_poll_notices_directory_changes_even_without_a_book_index(self):
        def token():
            return self.client.get("/api/import/jobs").json()["library_revision"]
        before = token()
        self.server.write_json_atomic(self.root / "config.json", {"book_directories": [str(self.first)]})
        updated = token()
        self.assertNotEqual(updated, before)
        self.assertEqual(self.server.CONFIG["book_directories"], [str(self.first)])
        self.server.set_reading_progress(self.book_id, 1, 2, str(self.first))
        self.server.flush_reading_progress()
        self.assertEqual(token(), updated)

    def test_poll_notices_removal_of_a_scanned_only_book(self):
        def token():
            return self.client.get("/api/import/jobs").json()["library_revision"]
        before = token()
        response = self.client.post("/api/books/delete", json={"books": [
            {"id": self.book_id, "directory": str(self.first)}
        ]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotEqual(token(), before)
        self.assertFalse(Path(self.server.BOOKS_INDEX_FILE).exists())

    def test_reused_name_cannot_inherit_or_overwrite_the_archived_progress(self):
        from tests.test_import_books import make_epub
        source = self.first / "sample.epub"
        book_id = "sample_data"
        query = {"book_id": book_id, "directory": str(self.first)}
        def publish(text):
            make_epub(source, "sample", text)
            response = self.client.post("/api/import/book", json={"path": str(source)})
            self.assertEqual(response.status_code, 200, response.text)
        def key(name):
            page = self.client.get("/read/" + name + "/0", params={"dir": str(self.first)})
            return BeautifulSoup(page.text, "html.parser").select_one("#main")["data-progress-key"]
        def save(position, scope):
            return self.client.post("/api/progress", json={**query, "chapter_index": 0,
                "chapter_href": "chapter.xhtml", "paragraph_index": position, "progress_key": scope})

        publish("First")
        original_key = key(book_id)
        self.assertEqual(save(5, original_key).status_code, 200)
        publish("First revised")
        self.assertEqual(key(book_id), original_key)
        self.assertEqual(self.client.get("/api/progress", params=query).json()["paragraph_index"], 5)
        removed = self.client.post("/api/books/delete", json={"books": [{"id": book_id, "directory": str(self.first)}]})
        self.assertEqual(removed.status_code, 200)
        archived, = self.server.load_trash_index()
        publish("Second")
        current_key = key(book_id)
        self.assertEqual(self.client.get("/api/progress", params=query).json(), {})
        self.assertNotEqual(current_key, original_key)
        self.assertEqual(save(2, current_key).status_code, 200)
        self.assertEqual(save(9, original_key).status_code, 409)
        restored = self.client.post("/api/books/trash/restore", json={"id": archived}).json()["id"]
        self.assertNotEqual(book_id, restored)
        self.assertEqual(key(restored), original_key)
        self.assertEqual(self.client.get("/api/progress", params={**query, "book_id": restored}).json()["paragraph_index"], 5)
        self.assertEqual(self.client.get("/api/progress", params=query).json()["paragraph_index"], 2)
        cards = {book["id"]: book for book in self.server.scan_all_books()}
        self.assertEqual(cards[book_id]["progress_key"], current_key)
        self.assertEqual(cards[restored]["progress_key"], original_key)
        self.assertEqual(cards[restored]["progress"]["paragraph_index"], 5)

    def test_legacy_book_keeps_its_original_key_when_restored_beside_a_new_import(self):
        from tests.test_import_books import make_epub
        payload = {**self.query, "chapter_index": 1, "paragraph_index": 6}
        self.assertEqual(self.client.post("/api/progress", json=payload).status_code, 200)
        before, = self.server.scan_all_books()
        self.client.post("/api/books/delete", json={"books": [{"id": self.book_id, "directory": str(self.first)}]})
        archived, = self.server.load_trash_index()
        source = self.first / "book.epub"
        make_epub(source, "book", "new")
        self.assertEqual(self.client.post("/api/import/book", json={"path": str(source)}).status_code, 200)
        result = self.client.post("/api/books/trash/restore", json={"id": archived}).json()
        cards = {book["id"]: book for book in self.server.scan_all_books()}
        self.assertNotEqual(cards[self.book_id]["progress_key"], before["progress_key"])
        self.assertEqual(cards[result["id"]]["progress_key"], before["progress_key"])
        self.assertEqual(cards[result["id"]]["progress"]["paragraph_index"], 6)

    def test_legacy_records_are_validated_and_never_shared_across_shelves(self):
        store = self.server.CONFIG["reading_progress"]
        for record in ({}, {"paragraph_index": 3}, {"chapter_index": -1}, {"chapter_index": 5},
                       {"chapter_index": 1.1}, {"chapter_index": 1, "paragraph_index": False}):
            with self.subTest(record=record):
                store[self.book_id] = record
                self.assertEqual(self.progress(), {})
                self.assertIsNone(self.server.scan_all_books()[0]["progress_percent"])
        store[self.book_id] = {"chapter_index": "1"}
        self.assertEqual(self.progress(), {"chapter_index": 1, "paragraph_index": 0})
        self.publish(self.other, ["a.xhtml", "b.xhtml"])
        self.assertEqual(self.progress(), {})
        self.assertEqual(self.progress(self.other), {})
        self.server.set_reading_progress(self.book_id, 0, 7, str(self.first))
        self.assertEqual(self.progress()["paragraph_index"], 7)
        self.assertEqual(self.progress(self.other), {})

    def test_shelf_resume_resolves_chapter_and_preserves_directory(self):
        href = "notes/注#2 & 3.xhtml"
        self.publish(self.first, ["a.xhtml", href])
        query = {"dir": str(self.first), "resume_chapter": 0, "resume_href": href}
        page = self.client.get("/read/book_data", params=query)
        self.assertEqual(page.status_code, 200)
        self.assertEqual(page.url.path, "/read/book_data/1")
        self.assertEqual(dict(page.url.params), {"dir": str(self.first)})
        shelf = BeautifulSoup(self.client.get("/").text, "html.parser")
        reader = BeautifulSoup(page.text, "html.parser")
        self.assertEqual(shelf.select_one("a[data-progress-key]")["data-progress-key"],
                         reader.select_one("#main")["data-progress-key"])
        for params in ({}, {"resume_chapter": "bad"}, {"resume_chapter": 7},
                       {"resume_chapter": 1, "resume_href": "removed.xhtml"}):
            url = self.client.get("/read/book_data", params={"dir": str(self.first), **params}).url
            self.assertEqual(url.path, "/read/book_data/0")

    def test_legacy_client_cannot_read_or_replace_one_of_two_identical_ids(self):
        payload = {"book_id": self.book_id, "chapter_index": 1, "paragraph_index": 5}
        self.assertEqual(self.client.post("/api/progress", json=payload).status_code, 200)
        self.assertEqual(self.progress()["paragraph_index"], 5)
        self.publish(self.other, ["a.xhtml", "b.xhtml"])
        response = self.client.get("/api/progress", params={"book_id": self.book_id})
        self.assertEqual(response.json(), {})
        result = self.client.post("/api/progress", json={**payload, "paragraph_index": 0})
        self.assertEqual(result.status_code, 409)
        self.assertEqual(self.progress()["paragraph_index"], 5)
        self.assertEqual(self.progress(self.other), {})

    def test_quoted_directory_uses_the_same_key_and_invalid_identity_does_not_change_it(self):
        path = f'"{self.first}"'
        payload = {**self.query, "directory": path, "chapter_index": 1, "paragraph_index": 2}
        self.assertEqual(self.client.post("/api/progress", json=payload).status_code, 200)
        self.assertEqual(self.progress(), {"chapter_index": 1, "paragraph_index": 2})
        self.assertEqual(self.progress(path), self.progress())
        for extra in [{"directory": []}, {"directory": 1}, {"directory": "a\0b"},
                      {"book_id": "x/book_data"}, {"book_id": "a\0b"}]:
            with self.subTest(extra=extra):
                response = self.client.post("/api/progress", json={**payload, **extra, "chapter_index": 0})
                self.assertEqual(response.status_code, 400)
        self.assertEqual(self.progress()["chapter_index"], 1)

    def test_bad_chapter_data_cannot_break_the_shelf_or_replace_saved_progress(self):
        self.publish(self.other, ["a.xhtml"])
        save = {**self.query, "chapter_index": 1, "paragraph_index": 3}
        self.assertEqual(self.client.post("/api/progress", json=save).status_code, 200)
        self.server.add_to_books_index(self.book_id, str(self.first), "试读")
        path = self.first / self.book_id / "book.json"
        for field, value in [("text", 42), ("content", []), ("href", {})]:
            with self.subTest(field=field):
                self.publish(self.first, ["a.xhtml", "b.xhtml"])
                book = json.loads(path.read_text(encoding="utf-8"))
                book["spine"][0][field] = value
                self.server.write_json_atomic(path, book)
                self.assertEqual(len(self.server.scan_all_books()), 2)
                self.assertEqual(self.progress(), {})
                self.assertEqual(self.client.post("/api/progress", json={**save, "chapter_index": 0}).status_code, 409)
        self.publish(self.first, ["a.xhtml", "b.xhtml"])
        self.assertEqual(self.progress(), {"chapter_index": 1, "paragraph_index": 3})

    def test_redirect_keeps_query_separate_from_encoded_book_names(self):
        for name in ("book%231_data", "book%3F2_data"):
            for extra in ([], [("resume_chapter", "1"), ("resume_href", "notes#1.xhtml")]):
                with self.subTest(name=name, extra=extra):
                    query = [("dir", str(self.first)), ("from_start", "1"), ("tag", "a&b"), ("tag", "c")]
                    response = self.client.get("/read/" + name, params=query + extra, follow_redirects=False)
                    location = urlsplit(response.headers["location"])
                    self.assertEqual(location.path, f"/read/{name}/0")
                    self.assertEqual(parse_qsl(location.query), query)
