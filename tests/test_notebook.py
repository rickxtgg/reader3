import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import reading_tools
from book_index_utils import write_json_atomic
from reading_positions import book_key
from tests import test_lan


NOTEBOOK = "/api/annotations/notebook"
LOCATE = "/api/annotations/locate"


def row(number, *, kind="highlight", quote="晴空", note="", updated=None):
    return dict(id=f"{number:032x}", version=1, kind=kind, color="blue", note=note,
                chapter_index=0, chapter_href="a.xhtml", chapter_title="第一章",
                quote=quote, start=0, end=len(quote.encode("utf-16-le")) // 2, prefix="", suffix="",
                updated_at=number if updated is None else updated, scroll=0.25)


class NotebookTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "annotations.json"
        override = patch.object(reading_tools, "ANNOTATIONS_FILE", self.path)
        override.start()
        self.addCleanup(override.stop)
        self.books = [dict(id="same_data", title="夜读", author=author, location=path,
                           progress_key=f"{path}|same_data", extra="不可见")
                      for author, path in [("Reader A", "private-a"), ("乙", "private-b"), ("丙", "empty")]]
        self.a, self.b, self.empty = [book_key(book["progress_key"]) for book in self.books]
        self.removed = book_key("removed|same_data")
        self.shelf = Mock(return_value=self.books)
        self.resolve = Mock(side_effect=AssertionError("打开笔记本不应加载单书正文"))
        app = FastAPI()
        reading_tools.install(app, self.resolve, self.shelf)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def query(self, **data):
        response = self.client.post(NOTEBOOK, json=data)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")
        return response.json()

    def test_only_listed_copies_contribute_to_results_filters_and_export(self):
        write_json_atomic(self.path, {
            self.a: [row(1), row(2, kind="bookmark", quote="", note="书签备注")],
            self.b: [row(3, note="一段笔记")],
            self.removed: [row(4, note="旧书摘录")],
        })
        result = self.query()
        self.assertEqual(result["total"], 3)
        self.assertEqual([i["book"] for i in result["items"]], [self.b, self.a, self.a])
        self.assertEqual(result["items"][1]["scroll"], 0.25)
        self.assertEqual([b["count"] for b in result["books"]], [2, 1])
        for book, source in zip(result["books"], self.books):
            self.assertEqual(book["directory"], source["location"])
            self.assertEqual(book["progress_key"], source["progress_key"])
            self.assertNotIn("extra", book)
        copy = self.query(book=self.a)
        self.assertEqual(copy["books"], result["books"])
        self.assertEqual(copy["items"], result["items"][1:])
        self.assertEqual(self.query(book=self.removed, export=True)["items"], [])
        self.books.pop(0)
        self.assertEqual(self.query(export=True)["items"], result["items"][:1])

    def test_search_fields_and_combined_filters_include_bookmark_notes(self):
        write_json_atomic(self.path, {
            self.a: [row(1, quote="NEW\nMoon", note="  "), row(2, kind="bookmark", note="景物\n描写")],
            self.b: [row(3, note="隔夜有雨"), row(4, kind="bookmark")],
        })
        for text, subset in [("夜读", [4, 3, 2, 1]), ("reader a", [2, 1]), ("第一章", [4, 3, 2, 1]),
                             ("newMoon", [1]), ("景物描写", [2]), ("隔夜", [3]), ("不存在", [])]:
            with self.subTest(text=text):
                self.assertEqual([int(r["id"], 16) for r in self.query(query=text)["items"]], subset)
        self.assertEqual(self.query(kind="highlight", query="晴空")["total"], 1)
        self.assertEqual(self.query(kind="bookmark")["total"], 2)
        self.assertEqual(self.query(kind="note")["total"], 2)
        result = self.query(kind="note", book=self.a, query="景物")
        self.assertEqual([r["note"] for r in result["items"]], ["景物\n描写"])

    def test_paging_is_stable_and_reuses_one_snapshot_without_loading_any_book(self):
        write_json_atomic(self.path, {
            self.a: [row(i, updated=5) for i in range(60)],
            self.b: [row(i, updated=5) for i in range(60, 120)],
        })
        with patch.object(Path, "read_bytes", autospec=True, side_effect=Path.read_bytes) as read:
            first = self.query()
            self.books.reverse()
            more = self.query(offset=40, limit=80)
            self.assertEqual(len(first["items"]), 40)
            self.assertEqual(len(more["items"]), 80)
            self.assertEqual(more["total"], 120)
            combined = first["items"] + more["items"]
            self.assertEqual(len({r["id"] for r in combined}), 120)
            self.assertEqual(self.query(offset=120)["items"], [])
            full = self.query(export=True, limit=1, offset=100)
            self.assertEqual(full["offset"], 0)
            self.assertEqual(full["items"], combined)
            self.assertEqual(read.call_count, 1)
        self.resolve.assert_not_called()

    def test_empty_or_broken_file_does_not_start_a_scan_or_write_any_data(self):
        self.assertEqual(self.query(), {"items": [], "books": [], "total": 0, "offset": 0})
        self.assertFalse(self.path.exists())
        self.path.write_bytes(b'{"bad":')
        self.assertEqual(self.client.post(NOTEBOOK, json={}).status_code, 503)
        self.assertEqual(self.path.read_bytes(), b'{"bad":')
        self.shelf.assert_not_called()

    def test_invalid_queries_and_nonpublic_book_ids_are_rejected(self):
        for body in [dict(kind="any"), dict(query="词" * 101), dict(limit=0), dict(limit=101),
                     dict(limit=True), dict(offset=-1), dict(offset="4"), dict(export=1),
                     dict(book="private-a|same_data"), dict(directory="path")]:
            with self.subTest(body=body):
                self.assertEqual(self.client.post(NOTEBOOK, json=body).status_code, 422)
        self.shelf.assert_not_called()


class NotebookAccessTests(unittest.TestCase):
    def setUp(self):
        # 复用临时书库、真实配对中间件和两个入口各自的书籍权限校验。
        self.site = test_lan.LanTests()
        self.addCleanup(self.site.doCleanups)
        self.site.setUp()

    def create(self, desktop):
        return self.site.tool(self.site.desktop, "annotations/create", desktop, kind="highlight",
                              note="看图", chapter_index=0, chapter_href="one.xhtml",
                              quote="第一章", start=0, end=3)

    def test_lan_requires_session_and_uses_public_references_only(self):
        site = self.site
        for path in [NOTEBOOK, LOCATE]:
            self.assertEqual(site.phone.post(path, json={}).status_code, 401)
            self.assertEqual(site.pc.post(path, json={}).status_code, 404)
        desktop, mobile = site.tool_refs()
        mark = self.create(desktop)
        page = site.tool(site.phone, "annotations/notebook", {}, export=True)
        row, = page["items"]
        book, = page["books"]
        self.assertEqual(row["book"], book["key"])
        self.assertEqual({name: book[name] for name in mobile}, mobile)
        self.assertEqual(book["key"], book_key(desktop["progress_key"]))
        self.assertEqual(page["items"], site.tool(site.desktop, "annotations/notebook", {})["items"])
        body = {**mobile, "id": mark["id"]}
        self.assertEqual(site.phone.post(LOCATE, json=body).status_code, 200)
        self.assertEqual(site.phone.post(LOCATE, json={**body, **desktop}).status_code, 409)
        self.assertEqual(site.phone.post(LOCATE, json={**body, "book_id": "invalid_data"}).status_code, 404)
        site.phone.post("/logout")
        self.assertEqual(site.phone.post(LOCATE, json=body).status_code, 401)
        self.assertEqual(site.phone.post(NOTEBOOK, json={"export": True}).status_code, 401)

    def test_only_locate_needs_the_latest_chapter_and_detects_removal(self):
        site = self.site
        desktop, mobile = site.tool_refs()
        mark = self.create(desktop)
        path = site.shelf / "sample_data" / "book.json"
        data = json.loads(path.read_bytes())
        data["spine"].insert(0, {**data["spine"][0], "id": "intro", "href": "intro.xhtml"})
        write_json_atomic(path, data)
        saved, = site.tool(site.phone, "annotations/notebook", {})["items"]
        self.assertEqual(saved["chapter_index"], 0)
        for client, ref in [(site.desktop, desktop), (site.phone, mobile)]:
            result = client.post(LOCATE, json={**ref, "id": mark["id"]})
            self.assertEqual(result.json(), {"chapter_index": 1, "chapter_href": "one.xhtml"})
            self.assertEqual(result.headers["cache-control"], "no-store")
        data["spine"].pop()
        write_json_atomic(path, data)
        body = {**mobile, "id": mark["id"]}
        self.assertEqual(site.phone.post(LOCATE, json=body).status_code, 409)
        self.assertEqual(site.tool(site.phone, "annotations/notebook", {})["items"], [saved])
        site.tool(site.desktop, "annotations/remove", desktop, id=mark["id"], version=mark["version"])
        self.assertEqual(site.phone.post(LOCATE, json=body).status_code, 404)
