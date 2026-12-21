import json
import unittest
from pathlib import Path

from bs4 import BeautifulSoup
from jinja2 import Environment, FileSystemLoader


class ReaderNavigationTest(unittest.TestCase):
    def test_toc_preserves_fragment_and_uses_saved_chapter_list(self):
        templates = Path(__file__).resolve().parents[1] / "templates"
        template = Environment(loader=FileSystemLoader(templates), autoescape=True)
        href = """text/O'Brien & "friends".xhtml"""
        chapters = [{"href": "cover.xhtml", "order": 0}, {"href": href, "order": 3}]
        target = href + "#note-2"
        html = template.get_template("reader.html").render(
            book={"metadata": {"title": "样书"}, "spine": chapters,
                  "toc": [{"title": "注释", "href": target, "file_href": href}]},
            current_chapter=chapters[1], chapter_index=1, book_id="book#1",
            book_dir="shelf", dir_q="?dir=shelf", prev_idx=0, next_idx=None,
            tts_config={}, content_html="<p>示例</p>",
        )
        page = BeautifulSoup(html, "html.parser")
        self.assertEqual(page.select_one(".toc-link")["data-target"], target)
        spine = json.loads(page.select_one("#main")["data-spine-hrefs"])
        self.assertEqual(spine.index(href), 1)
        self.assertEqual(page.select_one("[data-prev-url]")["data-prev-url"],
                         "/read/book%231/0?dir=shelf")
        self.assertIsNotNone(page.select_one('script[src="/static/js/reader.js"]'))
        self.assertFalse(page.select_one("#main").has_attr("data-handoff"))

    def test_shared_script_order_and_handoff_data(self):
        templates = Path(__file__).resolve().parents[1] / "templates"
        env = Environment(loader=FileSystemLoader(templates), autoescape=True)
        env.globals["asset_url"] = lambda path: f"/static/{path}?v=1"
        chapter = {"href": "intro.xhtml"}
        handoff = {"href": "book's & <notes>.xhtml", "paragraph": 2}
        for lan in (True, False):
            with self.subTest(lan=lan):
                html = env.get_template("reader.html").render(
                    book={"metadata": {"title": "书"}, "spine": [chapter], "toc": []},
                    current_chapter=chapter, chapter_index=0, book_id="book",
                    prev_idx=None, next_idx=None, tts_config={}, lan=lan, handoff=handoff,
                )
                page = BeautifulSoup(html, "html.parser")
                self.assertEqual(json.loads(page.select_one("#main")["data-handoff"]), handoff)
                self.assertFalse(page.select("script:not([src])"))
                scripts = [tag["src"] for tag in page.select("script[src]")]
                expected = ["reading-position", "tts-engine", "settings", "reader", "ui", "reader-layout"]
                indices = [scripts.index(f"/static/js/{name}.js?v=1") for name in expected]
                self.assertEqual(indices, sorted(indices))
                self.assertIsNotNone(page.select_one('link[href="/static/css/reader.css?v=1"]'))
