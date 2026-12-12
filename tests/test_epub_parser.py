import json
import os
import posixpath
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote
from zipfile import ZipFile

from bs4 import BeautifulSoup
from fastapi.testclient import TestClient

import reader3
from tests.support import load_test_server


def xhtml(body):
    return ('<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
            f'<head><title>文件标题</title></head><body>{body}</body></html>')


def write_epub(path, items, spine, *, metadata="", ncx=False):
    # 直接写 XHTML，避免 EbookLib 写入时先把 body 开头的文本节点丢掉。
    with ZipFile(path, "w") as archive:
        archive.writestr("mimetype", "application/epub+zip")
        archive.writestr("META-INF/container.xml", """
            <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
              <rootfiles><rootfile full-path="EPUB/content.opf"
                 media-type="application/oebps-package+xml"/></rootfiles>
            </container>""")
        manifest = []
        for uid, href, media, content, *properties in items:
            extra = f' properties="{properties[0]}"' if properties else ""
            manifest.append(f'<item id="{uid}" href="{href}" media-type="{media}"{extra}/>')
            archive.writestr(posixpath.normpath("EPUB/" + unquote(href)), content)
        refs = "".join(f'<itemref idref="{uid}"/>' for uid in spine)
        toc = ' toc="ncx"' if ncx else ""
        archive.writestr("EPUB/content.opf", f"""
            <package xmlns="http://www.idpf.org/2007/opf" unique-identifier="id"
                     version="{'2.0' if ncx else '3.0'}">
              <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                <dc:identifier id="id">test</dc:identifier>
                <dc:title>测试书</dc:title><dc:language>zh</dc:language>{metadata}
              </metadata>
              <manifest>{''.join(manifest)}</manifest>
              <spine{toc}>{refs}</spine>
            </package>""")


class EpubParserTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "sample.epub"
        self.out = self.root / "library" / "sample_data"

    def parse(self, *args, **kwargs):
        write_epub(self.source, *args, **kwargs)
        return reader3.process_epub(str(self.source), str(self.out))

    def test_body_text_survives_as_text_and_metadata_skips_empty_authors(self):
        body = '开头 &amp; &lt;code&gt; <p>正文</p> &lt;b&gt;结尾&lt;/b&gt;'
        book = self.parse([
            ("a", "a.xhtml", "application/xhtml+xml", xhtml(body)),
            ("b", "b.xhtml", "application/xhtml+xml", xhtml("只有文本")),
        ], ["a", "b"], metadata="<dc:creator/><dc:creator>作者</dc:creator>")
        first, second = book.spine
        self.assertEqual(first.text, "开头 & <code> 正文 <b>结尾</b>")
        html = BeautifulSoup(first.content, "html.parser")
        self.assertEqual(reader3.extract_plain_text(html), first.text)
        self.assertIsNone(html.find(["code", "b"]))
        self.assertEqual(second.text, "只有文本")
        self.assertEqual(book.metadata.authors, ["作者"])

    def test_legacy_html_and_xhtml_share_the_spine_and_fallback_toc(self):
        book = self.parse([
            ("first", "first.html", "text/html", "<html><head><title>文档</title><p>第一段</p></html>"),
            ("second", "second.htm", "text/html; charset=utf-8", "<body>第二段</body>"),
            ("third", "third.xhtml", "application/xhtml+xml", xhtml("第三段")),
        ], ["first", "second", "third"])
        self.assertEqual([c.text for c in book.spine], ["第一段", "第二段", "第三段"])
        self.assertEqual([c.href for c in book.spine], [e.href for e in book.toc])
        self.assertNotIn("<head>", book.spine[0].content)

    def test_utf16_chapters_without_bom_preserve_text_and_markup(self):
        content = xhtml('<p id="姓名">你好，读者！</p>')
        book = self.parse([
            ("le", "one.xhtml", "application/xhtml+xml", content.encode("utf-16-le")),
            ("be", "two.xhtml", "application/xhtml+xml", content.encode("utf-16-be")),
            ("bom", "three.xhtml", "application/xhtml+xml", content.encode("utf-16")),
            ("le_ws", "four.xhtml", "application/xhtml+xml", (" \n" + content).encode("utf-16-le")),
            ("be_ws", "five.xhtml", "application/xhtml+xml", ("\t" + content).encode("utf-16-be")),
        ], ["le", "be", "bom", "le_ws", "be_ws"])
        for chapter in book.spine:
            self.assertEqual(chapter.text, "你好，读者！")
            self.assertIn('id="姓名"', chapter.content)

    def test_legacy_html_declared_charset_and_navigation_are_honoured(self):
        nav = '<nav epub:type="toc"><ol><li><a href="a.htm">第一章</a></li></ol></nav>'
        book = self.parse([
            ("n", "toc.html", "text/html; charset=gb18030", xhtml(nav).encode("gb18030"), "nav"),
            ("a", "a.htm", "text/html; charset=gb18030", "<html><p>你好世界欢迎阅读</p></html>".encode("gb18030")),
        ], ["n", "a"])
        self.assertEqual([chapter.text for chapter in book.spine], ["第一章", "你好世界欢迎阅读"])
        self.assertEqual(book.spine[1].title, "第一章")

    def test_xhtml_cover_keeps_its_manifest_id_path_and_text(self):
        book = self.parse([
            ("front", "Text/front.xhtml", "application/xhtml+xml", xhtml("<p>扉页</p>"), "cover"),
            ("a", "a.xhtml", "application/xhtml+xml", xhtml("正文")),
        ], ["front", "a"])
        self.assertEqual([c.href for c in book.spine], ["Text/front.xhtml", "a.xhtml"])
        self.assertEqual((book.spine[0].id, book.spine[0].text), ("front", "扉页"))

    def test_missing_manifest_reference_cannot_publish_a_partial_replacement(self):
        chapter = ("a", "a.xhtml", "application/xhtml+xml", xhtml("正文"))
        self.parse([chapter], ["a"])
        old = (self.out / "book.json").read_bytes()
        with self.assertRaisesRegex(ValueError, "missing"):
            self.parse([chapter], ["a", "missing"])
        self.assertEqual((self.out / "book.json").read_bytes(), old)

    def test_navigation_fragment_targets_nav_document_and_external_link_cannot_rename_chapter(self):
        nav = ('<nav epub:type="toc"><ol><li><a href="#inside">本页</a></li>'
               '<li><a href="https://example.invalid/a.xhtml">站外链接</a></li>'
               '<li><a href="../a.xhtml">正文标题</a></li></ol></nav><p id="inside">内容</p>')
        book = self.parse([
            ("n", "notes/nav%231.xhtml", "application/xhtml+xml", xhtml(nav), "nav"),
            ("a", "a.xhtml", "application/xhtml+xml", xhtml("正文")),
        ], ["n", "a"])
        self.assertEqual(book.toc[0].href, "notes/nav%231.xhtml#inside")
        self.assertEqual([c.title for c in book.spine], ["本页", "正文标题"])
        self.assertIsNone(reader3.spine_index_for_href("https://example.invalid/a.xhtml", ["a.xhtml"]))

    def test_navigation_with_no_matching_chapter_falls_back_to_readable_content(self):
        nav = '<nav epub:type="toc"><ol><li><a href="removed.xhtml">旧标题</a></li></ol></nav>'
        items = [
            ("n", "nav.xhtml", "application/xhtml+xml", xhtml(nav), "nav"),
            ("a", "a.xhtml", "application/xhtml+xml", xhtml("正文")),
        ]
        book = self.parse(items, ["a"])
        self.assertEqual([entry.href for entry in book.toc], ["a.xhtml"])
        ncx = ('<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint>'
               '<navLabel><text>可用标题</text></navLabel><content src="../a.xhtml"/>'
               '</navPoint></navMap></ncx>')
        items.append(("ncx", "Index/toc.ncx", "application/x-dtbncx+xml", ncx))
        book = self.parse(items, ["a"], ncx=True)
        self.assertEqual(book.spine[0].title, "可用标题")

    def test_bad_navigation_does_not_block_readable_chapters(self):
        for uid, resource in [
            ("nav", ("nav.xhtml", "application/xhtml+xml", xhtml('<nav epub:type="toc"/>'), "nav")),
            ("nav", ("nav.xhtml", "application/xhtml+xml", xhtml('<nav epub:type="landmarks"/>'), "nav")),
            ("ncx", ("toc.ncx", "application/x-dtbncx+xml", '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"/>')),
        ]:
            with self.subTest(resource=resource):
                book = self.parse([
                    (uid, *resource),
                    ("a", "a.xhtml", "application/xhtml+xml", xhtml("正文")),
                ], ["a"], ncx=uid == "ncx")
                self.assertEqual(book.spine[0].text, "正文")
                self.assertEqual([e.href for e in book.toc], ["a.xhtml"])

    def test_broken_nav_falls_back_to_ncx_then_spine(self):
        chapter = ("a", "a.xhtml", "application/xhtml+xml", xhtml("正文"))
        ncx = ('<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>'
               '<navPoint><navLabel><text>旧目录</text></navLabel><content src="a.xhtml"/>'
               '</navPoint></navMap></ncx>')
        book = self.parse([
            ("nav", "nav.xhtml", "application/xhtml+xml", xhtml('<nav epub:type="toc"/>'), "nav"),
            ("ncx", "toc.ncx", "application/x-dtbncx+xml", ncx),
            chapter,
        ], ["a"], ncx=True)
        self.assertEqual(book.spine[0].title, "旧目录")
        no_ncx = self.parse([chapter], ["a"], ncx=True)
        self.assertEqual([e.href for e in no_ncx.toc], ["a.xhtml"])

    def test_missing_chapter_fails_and_releases_source_without_replacing_output(self):
        self.parse([("a", "a.xhtml", "application/xhtml+xml", xhtml("保留"))], ["a"])
        previous = (self.out / "book.json").read_bytes()
        damaged = self.root / "damaged.epub"
        with ZipFile(self.source) as original, ZipFile(damaged, "w") as archive:
            for name in original.namelist():
                if name != "EPUB/a.xhtml":
                    archive.writestr(name, original.read(name))
        try:
            reader3.process_epub(str(damaged), str(self.out))
        except KeyError:
            # 异常及 traceback 仍然存在时，Windows 也应能移动源文件。
            damaged.rename(self.root / "rejected.epub")
        else:
            self.fail("missing chapter unexpectedly accepted")
        self.assertEqual((self.out / "book.json").read_bytes(), previous)

    def test_utf16_navigation_in_encoded_file(self):
        nav = '<nav epub:type="toc"><ol><li><a href="../a.xhtml#part">第一章</a></li></ol></nav>'
        book = self.parse([
            ("nav", "index/nav%20file.xhtml", "application/xhtml+xml", xhtml(nav).encode("utf-16"), "nav"),
            ("a", "a.xhtml", "application/xhtml+xml", xhtml('<p id="part">正文</p>')),
        ], ["a"])
        self.assertEqual(book.spine[0].title, "第一章")
        self.assertEqual(book.toc[0].href, "a.xhtml#part")

    def test_nav_href_is_decoded_exactly_once_even_with_a_literal_percent_in_the_zip(self):
        nav = '<nav epub:type="toc"><ol><li><a href="a.xhtml">{}</a></li></ol></nav>'
        for name, other in (("toc%201.xhtml", "toc%25201.xhtml"), ("toc%25201.xhtml", "toc%201.xhtml")):
            with self.subTest(name=name):
                book = self.parse([
                    ("a", "a.xhtml", "application/xhtml+xml", xhtml("正文")),
                    ("n", name, "application/xhtml+xml", xhtml(nav.format("正确目录")), "nav"),
                    ("alt", other, "application/xhtml+xml", xhtml(nav.format("其他页面"))),
                ], ["n", "a"])
                self.assertEqual(book.spine[0].href, unquote(name))
                self.assertEqual(book.spine[0].text, "正确目录")
                self.assertEqual(book.spine[1].title, "正确目录")

    def test_paths_inside_and_above_opf_directory_remain_distinct(self):
        nav = ('<nav epub:type="toc"><ol>'
               '<li><a href="../Text/page.xhtml">上层</a></li>'
               '<li><a href="Text/page.xhtml">本层</a></li></ol></nav>')
        ncx = ('<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>'
               '<navPoint><navLabel><text>上层</text></navLabel><content src="../Text/page.xhtml"/></navPoint>'
               '<navPoint><navLabel><text>本层</text></navLabel><content src="Text/page.xhtml"/></navPoint>'
               '</navMap></ncx>')
        body = xhtml('<img src="../art/pic.png"/>')
        items = [
            ("a", "Text/page.xhtml", "application/xhtml+xml", body),
            ("b", "../Text/page.xhtml", "application/xhtml+xml", body),
            ("inner", "art/pic.png", "image/png", b"inner"),
            ("outer", "../art/pic.png", "image/png", b"outer"),
        ]
        for toc in [
            ("n", "toc.xhtml", "application/xhtml+xml", xhtml(nav), "nav"),
            ("ncx", "toc.ncx", "application/x-dtbncx+xml", ncx),
        ]:
            with self.subTest(toc=toc[1]):
                book = self.parse([*items, toc], ["a", "b"], ncx=toc[0] == "ncx")
                paths = [c.href for c in book.spine]
                self.assertEqual([reader3.spine_index_for_href(e.href, paths) for e in book.toc], [1, 0])
                self.assertEqual([c.title for c in book.spine], ["本层", "上层"])
                sources = [BeautifulSoup(c.content, "html.parser").img["src"] for c in book.spine]
                self.assertEqual([(self.out / name).read_bytes() for name in sources], [b"inner", b"outer"])

    def test_manifest_cover_image_precedes_old_metadata_for_other_image_formats(self):
        for suffix in ("webp", "gif", "avif"):
            with self.subTest(suffix=suffix):
                book = self.parse([
                    ("a", "a.xhtml", "application/xhtml+xml", xhtml('<img src="old.jpg"/>')),
                    ("old", "old.jpg", "image/jpeg", b"old"),
                    ("new", f"front.{suffix}", f"image/{suffix}", b"front", "cover-image"),
                ], ["a"], metadata='<meta name="cover" content="old"/>')
                self.assertEqual(book.cover_image, f"front.{suffix}")
                self.assertEqual((self.out / "images" / book.cover_image).read_bytes(), b"front")

    def test_nested_ncx_resolves_links_relative_to_ncx_file(self):
        ncx = ('<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>'
               '<navPoint><navLabel><text>子目录</text></navLabel><content src="a.xhtml#part"/>'
               '<navPoint><navLabel><text>根目录</text></navLabel><content src="../a.xhtml"/></navPoint>'
               '</navPoint></navMap></ncx>')
        book = self.parse([
            ("ncx", "notes/toc.ncx", "application/x-dtbncx+xml", ncx),
            ("root", "a.xhtml", "application/xhtml+xml", xhtml("开篇")),
            ("other", "notes/a.xhtml", "application/xhtml+xml", xhtml('<p id="part">注释</p>')),
        ], ["root", "other"], ncx=True)
        self.assertEqual([c.title for c in book.spine], ["根目录", "子目录"])
        self.assertEqual(book.toc[0].href, "notes/a.xhtml#part")
        self.assertEqual(book.toc[0].children[0].href, "a.xhtml")

    def test_navigation_in_spine_keeps_labels_and_order_after_skipped_items(self):
        nav = '<nav epub:type="toc"><ol><li><a href="a.xhtml#part">第一章</a></li></ol></nav>'
        book = self.parse([
            ("a", "a.xhtml", "application/xhtml+xml", xhtml('<p id="part">正文</p>')),
            ("nav", "nav.xhtml", "application/xhtml+xml", xhtml(nav), "nav"),
            ("art", "art.png", "image/png", b"art"),
        ], ["nav", "art", "a"])
        self.assertEqual([ch.order for ch in book.spine], [0, 1])
        self.assertEqual(book.spine[0].text, "第一章")
        self.assertEqual(book.spine[1].title, "第一章")
        self.assertEqual(book.toc[0].anchor, "part")

    def test_empty_ncx_uses_spine_and_epub2_cover_id(self):
        book = self.parse([
            ("ncx", "toc.ncx", "application/x-dtbncx+xml",
             '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap/></ncx>'),
            ("portrait", "frontispiece.png", "image/png", b"portrait"),
            ("a", "a.xhtml", "application/xhtml+xml", xhtml("<p>正文</p>")),
        ], ["a"], metadata='<meta name="cover" content="portrait"/>', ncx=True)
        self.assertEqual([entry.href for entry in book.toc], ["a.xhtml"])
        index = json.loads((self.out / "index.json").read_text(encoding="utf-8"))
        self.assertEqual(index["cover_image"], "frontispiece.png")

    def test_encoded_toc_path_distinguishes_literal_hash_from_anchor(self):
        nav = ('<nav epub:type="toc"><ol>'
               '<li><a href="Notes/n%232.xhtml#foot">第二章</a></li>'
               '<li><a href="Notes/n%231.xhtml">第一章</a></li></ol></nav>')
        book = self.parse([
            ("nav", "nav.xhtml", "application/xhtml+xml", xhtml(nav), "nav"),
            ("one", "Notes/n%231.xhtml", "application/xhtml+xml", xhtml("<p>一</p>")),
            ("two", "Notes/n%232.xhtml", "application/xhtml+xml", xhtml('<p id="foot">二</p>')),
        ], ["one", "two"])
        self.assertEqual([ch.title for ch in book.spine], ["第一章", "第二章"])
        self.assertEqual(reader3.spine_index_for_href(book.toc[0].href, [ch.href for ch in book.spine]), 1)
        self.assertEqual(reader3.chapter_title_from_toc(book, 1), "第二章")

    def test_toc_uses_a_unique_suffix_without_guessing_between_same_names(self):
        paths = ["Text/a/index.xhtml", "Text/b/index.xhtml", "Text/afterword.xhtml"]
        self.assertEqual(reader3.spine_index_for_href("Text/a/index.xhtml", paths), 0)
        self.assertEqual(reader3.spine_index_for_href("../b/index.xhtml#part", paths), 1)
        self.assertEqual(reader3.spine_index_for_href("afterword.xhtml", paths), 2)
        self.assertIsNone(reader3.spine_index_for_href("index.xhtml", paths))
        self.assertIsNone(reader3.spine_index_for_href("#part", paths))

    def test_encoded_image_names_and_remote_urls(self):
        body = ('<img src="../art/fig%231.png?size=3"/>'
                '<svg><image href="../art/fig%232.png"/></svg>'
                '<img src="../art/map.webp"/><img src="https://example.org/map.webp"/>')
        book = self.parse([
            ("a", "Text/a.xhtml", "application/xhtml+xml", xhtml(body)),
            ("one", "art/fig%231.png", "image/png", b"one"),
            ("two", "art/fig%232.png", "image/png", b"two"),
            ("map", "art/map.webp", "image/webp", b"map"),
        ], ["a"])
        html = BeautifulSoup(book.spine[0].content, "html.parser")
        first, webp, remote = html.find_all("img")
        self.assertEqual((self.out / first["src"]).read_bytes(), b"one")
        self.assertEqual((self.out / html.image["href"]).read_bytes(), b"two")
        self.assertEqual((self.out / webp["src"]).read_bytes(), b"map")
        self.assertEqual(remote["src"], "https://example.org/map.webp")

    def test_image_names_remain_usable_when_originals_are_invalid_on_windows(self):
        used = set()
        for i, name in enumerate(("NUL.png", "con.scan.png", "☉.png", "图" * 260 + ".png")):
            self.assertEqual(reader3._unique_image_filename(name, i, used), f"image_{i}.png")
        self.assertEqual(reader3._unique_image_filename("IMAGE_0.png", 4, used), "IMAGE_0_2.png")

    def test_local_svg_fragments_survive_import_for_both_image_elements(self):
        body = ('<img src="../art/sprite.svg#top"/>'
                '<svg><image href="../art/sprite.svg#bottom"/></svg>')
        book = self.parse([
            ("a", "Text/a.xhtml", "application/xhtml+xml", xhtml(body)),
            ("svg", "art/sprite.svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"/>'),
        ], ["a"])
        html = BeautifulSoup(book.spine[0].content, "html.parser")
        self.assertEqual(html.img["src"], "images/sprite.svg#top")
        self.assertEqual(html.image["href"], "images/sprite.svg#bottom")

    def test_cover_and_distinct_images_reach_reader(self):
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root)
        server = load_test_server()
        config = server._merge_config_defaults({"book_directories": [str(self.out.parent)]})
        server.write_json_atomic(self.root / "config.json", config)
        settings = patch.multiple(server, CONFIG=config, _config_version=None,
                                  _book_cache=server.OrderedDict())
        settings.start()
        self.addCleanup(settings.stop)
        body = '<img src="../Other/map.png"/><img src="images/map.png"/>'
        self.parse([
            ("a", "Text/a.xhtml", "application/xhtml+xml", xhtml(body)),
            ("left", "Other/map.png", "image/png", b"left"),
            ("right", "Text/images/map.png", "image/png", b"right"),
            ("front", "Other/title.jpg", "image/jpeg", b"portrait", "cover-image"),
        ], ["a"])
        client = TestClient(server.app)
        shelf = BeautifulSoup(client.get("/").text, "html.parser")
        self.assertEqual(client.get(shelf.select_one(".book-cover")["src"]).content, b"portrait")
        page = BeautifulSoup(client.get("/read/sample_data/0").text, "html.parser")
        images = [client.get(img["src"]).content for img in page.select("#book-content img")]
        self.assertEqual(images, [b"left", b"right"])
