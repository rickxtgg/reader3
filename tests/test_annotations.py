import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError

import annotations
from book_index_utils import write_json_atomic
from reader3 import Book, BookMetadata, ChapterContent
from reading_positions import book_key


def chapter(href, title):
    return ChapterContent(href, href, title, "<p>看🌙</p>", "看🌙", 0)


class AnnotationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "annotations.json"
        self.book = Book(BookMetadata("夜读", "zh"), [chapter("moon.xhtml", "望月")], [], {}, "", "")
        self.key = "private-shelf|book_data|copy-1"
        self.ref = dict(book_id="book_data", directory="private-shelf", progress_key=self.key)
        self.selection = dict(kind="highlight", chapter_index=0, chapter_href="moon.xhtml",
                              quote="看🌙", start=7, end=10, prefix="抬头", suffix="。", scroll=0.3)

    def create(self, **changes):
        request = annotations.Create(**{**self.ref, **self.selection, **changes})
        return annotations.create(self.path, self.key, self.book, request)

    def items(self):
        return annotations.list_items(self.path, self.key, self.book)

    def identity(self, row):
        return dict(**self.ref, id=row["id"], version=row["version"])

    def edit(self, row, note, color="blue"):
        request = annotations.Edit(**self.identity(row), note=note, color=color)
        return annotations.edit(self.path, self.key, self.book, request)

    def remove(self, row):
        return annotations.remove(self.path, self.key, annotations.Remove(**self.identity(row)))

    def status(self, expected, fn, *args, **kwargs):
        with self.assertRaises(HTTPException) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.status_code, expected)

    def test_only_canonical_key_identifies_copy_and_client_paths_are_not_saved(self):
        self.assertEqual(self.items(), [])
        item = self.create(note="保留原文 <b>及符号</b>")
        self.assertEqual(self.items(), [item])
        self.assertEqual(item["chapter_title"], "望月")
        self.assertEqual(item["color"], "yellow")
        self.assertEqual(item["version"], 1)
        self.assertGreater(item["updated_at"], 0)
        self.assertRegex(item["id"], r"^[0-9a-f]{32}$")
        for field in self.ref:
            self.assertNotIn(field, item)
        self.assertNotIn("private-shelf", self.path.read_text(encoding="utf-8"))
        self.assertEqual(json.loads(self.path.read_bytes()), {book_key(self.key): [item]})
        # 局域网端传来的目录代号和电脑目录不同，由路由解析为同一把书籍键。
        alias = book_key(self.key)
        self.assertEqual(self.create(directory=alias, progress_key=alias), item)
        other = "private-shelf|book_data|copy-2"
        self.assertEqual(annotations.list_items(self.path, other, self.book), [])
        self.status(404, annotations.remove, self.path, other, annotations.Remove(**self.identity(item)))
        self.assertEqual(self.items(), [item])

    def test_retries_preserve_notes_and_distinct_selections_can_coexist(self):
        first = self.create(note="初稿")
        mark = self.create(kind="bookmark")
        second = self.create(start=14, end=17)
        updated = self.edit(first, "修订稿", "green")
        self.assertEqual(updated["id"], first["id"])
        self.assertEqual(updated["note"], "修订稿")
        self.assertEqual(updated["color"], "green")
        self.assertEqual(updated["version"], 2)
        self.assertEqual(self.create(note="初稿", scroll=0.7), updated)
        self.assertEqual(self.create(kind="bookmark"), mark)
        self.assertEqual(self.items(), [updated, second, mark])
        self.assertEqual(self.remove(mark), {"success": True})
        self.assertEqual(self.items(), [updated, second])

    def test_image_only_bookmarks_are_distinct_by_scroll(self):
        self.book.spine[0].content = '<img src="moon.png">'
        self.book.spine[0].text = ""
        params = dict(kind="bookmark", quote="", start=0, end=0, prefix="", suffix="")
        first = self.create(**params, scroll=0)
        end = self.create(**params, scroll=1)
        self.assertEqual(self.create(**params, scroll=0), first)
        self.assertEqual(self.items(), [end, first])

    def test_stale_edit_and_delete_cannot_discard_changes(self):
        first = self.create()
        updated = self.edit(first, "新笔记")
        self.status(409, self.edit, first, "旧改动")
        self.status(409, self.remove, first)
        self.assertEqual(self.items(), [updated])
        self.remove(updated)
        self.status(404, self.edit, updated, "旧改动")
        self.status(404, self.remove, updated)
        self.assertEqual(self.items(), [])

    def test_reordered_chapter_is_resolved_by_href_and_missing_note_stays_accessible(self):
        first = self.create(note="旧版记录")
        self.book.spine.insert(0, chapter("intro.xhtml", "前言"))
        self.book.spine[1].title = "望月（修订）"
        revised = {**first, "chapter_index": 1, "chapter_title": "望月（修订）"}
        self.assertEqual(self.items(), [revised])
        self.assertEqual(self.create(chapter_index=1), revised)
        self.book.spine.append(chapter("moon.xhtml", "同名章节"))
        self.assertIsNone(self.items()[0]["chapter_index"])
        del self.book.spine[1:]
        missing, = self.items()
        self.assertIsNone(missing["chapter_index"])
        self.assertEqual(missing["chapter_title"], "望月")
        self.assertEqual(missing["note"], "旧版记录")
        self.remove(missing)
        self.assertEqual(self.items(), [])

    def test_unknown_chapter_rejected_before_writing(self):
        self.status(409, self.create, chapter_href="other.xhtml")
        self.status(409, self.create, chapter_href="")
        self.assertFalse(self.path.exists())

    def test_chapter_filter_returns_only_current_highlights_even_after_reorder(self):
        self.book.spine.append(chapter("star.xhtml", "星光"))
        moon = self.create()
        self.create(kind="bookmark", note="书签笔记")
        star = self.create(chapter_index=1, chapter_href="star.xhtml")

        def highlights(index):
            return annotations.list_items(self.path, self.key, self.book, chapter_index=index)

        self.assertEqual(highlights(0), [moon])
        self.assertEqual(highlights(1), [star])
        self.book.spine.reverse()
        self.assertEqual(highlights(0), [{**star, "chapter_index": 0}])
        self.assertEqual(highlights(1), [{**moon, "chapter_index": 1}])
        self.book.spine.pop()
        self.assertEqual(highlights(1), [])
        self.assertEqual(len(self.items()), 3)

    def test_cached_snapshot_follows_atomic_replacement_and_is_not_mutated_by_clients(self):
        item = self.create(note="旧记录")
        with patch.object(Path, "read_bytes", autospec=True, side_effect=Path.read_bytes) as read:
            self.items()[0]["note"] = "未保存"
            self.assertEqual(self.items(), [item])
            self.assertEqual(read.call_count, 1)
            changed = {**item, "note": "新记录", "version": 2}
            write_json_atomic(self.path, {book_key(self.key): [changed]})
            self.assertEqual(self.items(), [changed])
            self.status(409, self.edit, item, "失效的更新")
            self.assertEqual(read.call_count, 2)

    def test_utf16_offset_length_and_strict_input_limits(self):
        for changes in [
            dict(start=-1), dict(start=7, end=9), dict(quote="", start=0, end=0),
            dict(quote="   "), dict(kind="bookmark", start=1, end=1, quote="", prefix="", suffix=""),
            dict(quote="甲" * 2001, start=0, end=2001), dict(prefix="前" * 41), dict(suffix="尾" * 41),
            dict(scroll=-0.01), dict(scroll=1.01), dict(scroll=float("nan")), dict(chapter_index=True),
            dict(kind="memo"), dict(color="red"), dict(note="记" * 5001), dict(version=1),
        ]:
            with self.subTest(fields=list(changes)), self.assertRaises(ValidationError):
                self.create(**changes)
        self.assertFalse(self.path.exists())
        row = self.create(quote="甲" * 2000, start=0, end=2000, prefix="前" * 40, note="记" * 5000)
        with self.assertRaises(ValidationError):
            annotations.Edit(**self.identity(row), color="green", note="", chapter_index=2)
        with self.assertRaises(ValidationError):
            annotations.Remove(**{**self.identity(row), "version": 0})

    def test_corruption_does_not_get_overwritten_by_any_operation(self):
        row = self.create()
        key = book_key(self.key)
        for broken in [b'{"partial":', json.dumps({key: [row, row]}).encode(),
                       json.dumps({key: [row], "a" * 32: [{"note": "incomplete"}]}).encode()]:
            self.path.write_bytes(broken)
            self.status(503, self.create)
            self.status(503, self.items)
            self.status(503, self.edit, row, "改动")
            self.status(503, self.remove, row)
            self.assertEqual(self.path.read_bytes(), broken)

    def test_failed_atomic_replacement_leaves_last_valid_file(self):
        item = self.create()
        with patch("book_index_utils.os.replace", side_effect=PermissionError("busy")):
            self.status(503, self.edit, item, "改动")
        self.assertEqual(self.items(), [item])

    def test_concurrent_creates_and_edits_are_serialized(self):
        def save(i):
            return self.create(start=i, end=i + 3)

        def update(item):
            try:
                self.edit(item, "修订")
                return 200
            except HTTPException as exc:
                return exc.status_code

        with ThreadPoolExecutor(max_workers=4) as pool:
            rows = list(pool.map(save, (0, 3, 6, 9, 0, 3, 6, 9)))
            self.assertEqual(rows[:4], rows[4:])
            self.assertCountEqual(self.items(), rows[:4])
            self.assertCountEqual(pool.map(update, [rows[0]] * 3), [200, 409, 409])
            self.assertEqual(self.items()[0]["version"], 2)
