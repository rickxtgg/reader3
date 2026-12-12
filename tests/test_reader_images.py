import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from bs4 import BeautifulSoup
from fastapi.testclient import TestClient

from tests.support import load_test_server


class ReaderImageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.shelf = root / "书库 #1"
        self.book = self.shelf / "sample_data"
        self.images = self.book / "images"
        self.images.mkdir(parents=True)
        server = self.server = load_test_server()
        config = server._merge_config_defaults({"book_directories": [str(self.shelf)]})
        patches = patch.multiple(server, _current_config=lambda: config, CONFIG=config,
                                 BOOKS_INDEX_FILE=str(root / "index.json"), _book_cache=server.OrderedDict())
        patches.start()
        self.addCleanup(patches.stop)
        self.client = TestClient(server.app)
        self.addCleanup(self.client.close)
        server.write_json_atomic(self.book / "index.json", {"title": "读图", "chapters": 1})

    def render(self, html):
        (self.images / "map.png").write_bytes(b"other")
        (self.images / "map_2.png").write_bytes(b"chapter")
        self.server.write_json_atomic(self.book / "book.json", {
            "metadata": {"title": "读图", "language": "zh"},
            "spine": [{"id": "one", "href": "Text/one.xhtml", "title": "图",
                       "content": html, "text": "", "order": 0}],
            "images": {"Other/map.png": "images/map.png", "Text/images/map.png": "images/map_2.png"},
        })
        page = self.client.get("/read/sample_data/0", params={"dir": str(self.shelf)})
        self.assertEqual(page.status_code, 200)
        return BeautifulSoup(page.text, "html.parser").select_one("#book-content")

    def check_image(self, src, expected):
        self.assertEqual(parse_qs(urlsplit(src).query)["dir"], [str(self.shelf)])
        self.assertEqual(self.client.get(src).content, expected)

    def test_already_mapped_image_and_original_srcset_have_different_bases(self):
        body = self.render('<picture><source srcset="images/map.png 1x, ../Other/map.png 2x"/>'
                           '<img data-src="unrelated" src="images/map.png" alt="地图"/></picture>')
        self.assertEqual(body.img["data-src"], "unrelated")
        self.check_image(body.img["src"], b"other")
        small, large = body.source["srcset"].split(", ")
        self.check_image(small.split()[0], b"chapter")
        self.check_image(large.split()[0], b"other")

    def test_inline_urls_do_not_damage_css_fragments_or_quoted_paths(self):
        body = self.render("""<div style="background:url( 'images/map.png' ); filter:url(#mask)">图</div>
                           <svg><image xlink:href="images/map_2.png#detail"/></svg>""")
        style = body.div["style"]
        self.assertIn("url(#mask)", style)
        self.check_image(style.split("url(", 1)[1].split(")", 1)[0].strip(" '\""), b"chapter")
        self.assertEqual(urlsplit(body.image["xlink:href"]).fragment, "detail")
        self.check_image(body.image["xlink:href"], b"chapter")

    def test_external_and_embedded_images_and_plain_text_are_unchanged(self):
        body = self.render('<img src="//example.org/a.png" srcset="data:image/png;base64,AA== 1x, images/map.png 2x"/>'
                           '<p>正文中提到 srcset="images/map.png"。</p>')
        self.assertEqual(body.img["src"], "//example.org/a.png")
        self.assertTrue(body.img["srcset"].startswith("data:image/png;base64,AA== 1x, "))
        self.check_image(body.img["srcset"].split()[-2], b"chapter")
        self.assertEqual(body.p.text, '正文中提到 srcset="images/map.png"。')

    def test_text_only_shelf_does_not_deserialize_the_entire_book_for_cover_lookup(self):
        (self.book / "book.json").write_text('{"spine":[]}', encoding="utf-8")
        original_load = json.load
        files = []
        def track(file, *args, **kwargs):
            files.append(Path(file.name))
            return original_load(file, *args, **kwargs)

        with patch.object(self.server.json, "load", side_effect=track):
            info, = self.server.scan_all_books()
        self.assertEqual(info["cover"], "")
        self.assertNotIn(self.book / "book.json", files)

    def test_cover_lookup_skips_folders_and_non_image_files(self):
        (self.book / "book.json").write_text('{"spine":[]}', encoding="utf-8")
        (self.images / "cover.jpg").mkdir()
        (self.images / "front.txt").write_bytes(b"text")
        (self.images / "page.png").write_bytes(b"picture")
        self.assertEqual(self.server.find_cover_image(str(self.shelf), self.book.name), "page.png")
