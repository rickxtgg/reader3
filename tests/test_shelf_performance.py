"""书架性能回归用文件解析次数做断言，避免依赖机器速度或磁盘缓存。"""
import json
import os
import tempfile
import unittest
from collections import Counter, OrderedDict
from pathlib import Path
from unittest.mock import patch

from tests.support import load_test_server


class ShelfPerformanceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.shelf = self.root / "shelf"
        self.progress = {}
        self.config = {"book_directories": [str(self.shelf)], "reading_progress": self.progress}
        self.index = self.root / "books_index.json"
        self.server = load_test_server()
        isolated = patch.multiple(
            self.server, BOOKS_INDEX_FILE=str(self.index), CONFIG=self.config, BOOK_CACHE_MAX=2,
            _current_config=lambda: self.config,
            _shelf_metadata={}, _book_cache=OrderedDict(),
        )
        isolated.start()
        self.addCleanup(isolated.stop)

    def publish(self, name="example_data", *, shelf=None, cover=None, chapters=("a", "b")):
        folder = (shelf or self.shelf) / name
        images = folder / "images"
        images.mkdir(parents=True, exist_ok=True)
        metadata = dict(title=name, chapters=len(chapters))
        if cover:
            metadata["cover_image"] = cover
        self.server.write_json_atomic(folder / "index.json", metadata)
        self.server.write_json_atomic(folder / "book.json", {
            "metadata": {"title": name, "language": "zh"},
            "spine": [dict(id=href, href=href, title=href, text=href, order=i,
                           content='<img src="images/selected.jpg">') for i, href in enumerate(chapters)],
        })
        return folder

    def scan(self):
        reads = Counter()
        load = json.load

        def track(file, *args, **kwargs):
            reads[Path(file.name).name] += 1
            return load(file, *args, **kwargs)

        with patch.object(json, "load", track):
            cards = self.server.scan_all_books()
        return cards, reads

    def test_notebook_scan_never_parses_legacy_cover_or_listening_text_even_when_cold(self):
        folder = self.publish()
        for image in ("front.jpg", "selected.jpg"):
            (folder / "images" / image).write_bytes(b"jpg")
        self.progress[folder.name] = {"chapter_index": 0}
        load = json.load

        def track(file, *args, **kwargs):
            self.assertNotEqual(Path(file.name).name, "book.json")
            return load(file, *args, **kwargs)

        with patch.object(json, "load", track):
            books = self.server.notebook_shelf()
        self.assertEqual(len(books), 1)
        card = self.server.scan_all_books()[0]
        self.assertEqual(books[0], {k: card[k] for k in ("id", "location", "progress_key", "title", "author")})
        self.assertEqual(card["cover"], "selected.jpg")
        self.assertEqual(card["progress"]["chapter_index"], 0)

    def test_repeated_scan_reuses_only_metadata_and_reads_the_global_index_once(self):
        names = [f"example{i}_data" for i in range(20)]
        self.server.write_json_atomic(self.index, [dict(directory=str(self.shelf), id=n) for n in names])
        for name in names:
            folder = self.publish(name)
            for image in ("front.jpg", "selected.jpg"):
                (folder / "images" / image).touch()
            self.progress[name] = dict(chapter_index=0, chapter_href="a")
        self.server._book_cache["in-use"] = ((), object())
        cards, cold = self.scan()
        self.assertEqual([card["id"] for card in cards], names)
        self.assertTrue(all(card["cover"] == "selected.jpg" for card in cards))
        self.assertEqual(cold, {"books_index.json": 1, "book.json": 20, "index.json": 20})
        again, warm = self.scan()
        self.assertEqual(cards, again)
        self.assertEqual(warm, {"books_index.json": 1})
        self.assertEqual(list(self.server._book_cache), ["in-use"])
        # 调用方修改返回值以及服务端更新段落都不应破坏摘要或触发全文解析。
        cards[0]["progress_detail"].clear()
        self.progress[names[0]]["paragraph_index"] = 5
        changed, reads = self.scan()
        self.assertEqual(changed[0]["progress_detail"]["chapter_title"], "a")
        self.assertEqual(changed[0]["progress"]["paragraph_index"], 5)
        self.assertEqual(reads, warm)
        self.progress[names[0]] = dict(chapter_index=1, chapter_href="b")
        changed, reads = self.scan()
        self.assertEqual(changed[0]["progress_detail"]["chapter_title"], "b")
        self.assertEqual(reads["book.json"], 1)

    def test_external_replacement_invalidates_equal_length_and_timestamp(self):
        folder = self.publish(chapters=("a", "b"))
        self.progress[folder.name] = dict(chapter_index=0, chapter_href="a")
        original = self.server.scan_all_books()[0]
        self.assertEqual(original["progress"]["chapter_index"], 0)
        for name in ("index.json", "book.json"):
            path = folder / name
            before = path.stat()
            data = json.loads(path.read_text(encoding="utf8"))
            if name == "book.json":
                data["spine"].reverse()
            else:
                data["title"] = data["title"].upper()
            self.server.write_json_atomic(path, data)
            os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
            self.assertEqual(before.st_size, path.stat().st_size)
        changed = self.server.scan_all_books()[0]
        self.assertEqual(changed["title"], folder.name.upper())
        self.assertNotEqual(changed["revision"], original["revision"])
        self.assertEqual(changed["progress"]["chapter_index"], 1)
        (folder / "index.json").write_text("{}", encoding="utf8")
        self.assertEqual(self.server.scan_all_books(), [])
        self.assertFalse(self.server._shelf_metadata)

    def test_legacy_cover_tracks_added_and_removed_images(self):
        folder = self.publish(cover="selected.jpg")
        cover = lambda: self.server.scan_all_books()[0]["cover"]
        self.assertEqual(cover(), "")
        (folder / "front.png").touch()
        self.assertEqual(cover(), "front.png")
        selected = folder / "images" / "selected.jpg"
        selected.touch()
        self.assertEqual(cover(), "selected.jpg")
        selected.unlink()
        self.assertEqual(cover(), "front.png")
        (folder / "front.png").unlink()
        self.assertEqual(cover(), "")

    def test_no_stale_progress_when_a_second_copy_appears(self):
        first = self.publish()
        self.progress[first.name] = {"chapter_index": 0}
        self.assertTrue(self.server.scan_all_books()[0]["progress"])
        second = self.publish(shelf=self.root / "other")
        self.server.write_json_atomic(self.index, [dict(directory=str(second.parent), id=second.name)])
        cards = self.server.scan_all_books()
        self.assertEqual(len(cards), 2)
        self.assertTrue(all(not card["progress"] for card in cards))
        self.config["book_directories"].clear()
        only, = self.server.scan_all_books()
        self.assertTrue(only["progress"])
        self.assertEqual(len(self.server._shelf_metadata), 1)

    def test_capacity_limit_does_not_evict_every_entry_on_a_long_scan(self):
        for i in range(5):
            self.publish(f"{i}_data")
        with patch.object(self.server, "_SHELF_METADATA_LIMIT", 3):
            self.scan()
            cards, reads = self.scan()
            self.assertEqual(len(cards), 5)
            self.assertEqual(len(self.server._shelf_metadata), 3)
            self.assertEqual(reads["index.json"], 2)
        self.server.BOOK_CACHE_MAX = 0
        _, reads = self.scan()
        self.assertEqual(reads["index.json"], 5)
        self.assertFalse(self.server._shelf_metadata)
