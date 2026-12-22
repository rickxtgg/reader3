import unittest
from unittest.mock import patch

from bs4 import BeautifulSoup
from fastapi import HTTPException

from book_search import search
from reader3 import Book, BookMetadata, ChapterContent, extract_plain_text


def book_with(*texts):
    chapters = [
        ChapterContent(str(i), f"private/{i}.html", f"篇章 {i}", "", text, i)
        for i, text in enumerate(texts)
    ]
    return Book(BookMetadata("测试书", "zh"), chapters, [], {}, "private/book.epub", "")


class BookSearchTests(unittest.TestCase):
    def test_literal_search_uses_imported_plain_text_and_preserves_case_and_spaces(self):
        html = '<p id="private">前言 <b>Rea</b>Der &amp; 书<em>签</em> [a-z]+ 后记</p>'
        text = extract_plain_text(BeautifulSoup(html, "html.parser"))
        book = book_with(text)
        book.spine[0].content = html
        with patch("book_search.BeautifulSoup", side_effect=AssertionError("重复解析")):
            found = search(book, " reader&书签\n[A-Z]+ ")
        self.assertEqual(found, {
            "total": 1,
            "results": [{
                "chapter_index": 0, "chapter_title": "篇章 0", "occurrence": 0,
                "before": "前言 ", "match": "Rea Der & 书 签 [a-z]+", "after": " 后记",
            }],
        })
        self.assertNotIn("private", str(found))

    def test_legacy_html_fallback_extracts_body_not_metadata_or_scripts(self):
        book = book_with("")
        chapter = book.spine[0]
        chapter.title = ""
        chapter.content = (
            "<html><head><title>private</title></head><body><script>private</script>"
            "<p>A&nbsp;<em>&amp;</em>B</p><img src='private.png'></body></html>"
        )
        self.assertEqual(search(book, "private")["total"], 0)
        result, = search(book, "A & B")["results"]
        self.assertEqual(result["match"], "A & B")
        self.assertEqual(result["chapter_title"], "第 1 节")

    def test_legacy_html_without_body_or_with_bom_only_text(self):
        book = book_with("", "\ufeff \n")
        for chapter in book.spine:
            chapter.content = "<html><head><title>旧标题</title></head><p>山谷</p></html>"
        self.assertEqual(search(book, "山谷")["total"], 2)
        self.assertEqual(search(book, "旧标题")["total"], 0)

    def test_whitespace_mapping_and_ascii_only_folding(self):
        book = book_with("\ufeff山\t \u3000a\n山\x1c\x85A\u00a0山\ufeffA 🍃 É é")
        hit = search(book, " 山\ufeffA ")
        self.assertEqual([row["match"] for row in hit["results"]], ["山\t \u3000a", "山\x1c\x85A", "山 A"])
        self.assertEqual(search(book, "🍃É")["total"], 1)
        self.assertEqual(search(book, "é")["total"], 1)

    def test_skip_across_chapters_keeps_non_overlapping_chapter_occurrences(self):
        book = book_with("一" * 7, "中间", "一" * 101, "一一")
        page = search(book, "一一", offset=2)
        self.assertEqual(page["total"], 54)
        self.assertEqual(len(page["results"]), 40)
        ids = [(r["chapter_index"], r["occurrence"]) for r in page["results"]]
        self.assertEqual(ids, [(0, 2)] + [(2, i) for i in range(39)])
        tail = search(book, "一一", offset=42)
        ids = [(r["chapter_index"], r["occurrence"]) for r in tail["results"]]
        self.assertEqual(ids, [(2, i) for i in range(39, 50)] + [(3, 0)])
        self.assertEqual(search(book, "一一", 10**30), {"total": 54, "results": []})

    def test_frequent_word_returns_bounded_snippets_and_exact_total(self):
        book = book_with("风" * 100_000, "风" * 100_000)
        response = search(book, "风", 99_999)
        self.assertEqual(response["total"], 200_000)
        self.assertEqual(len(response["results"]), 40)
        self.assertEqual(response["results"][0]["before"], "风" * 32)
        self.assertEqual(response["results"][0]["after"], "")
        self.assertEqual(response["results"][1]["before"], "")
        self.assertEqual(response["results"][1]["after"], "风" * 32)

    def test_empty_book_invalid_query_and_offset(self):
        book = book_with()
        self.assertEqual(search(book, "文" * 100), {"total": 0, "results": []})
        for query, offset in [("", 0), (" \t\u3000\ufeff", 0), ("文" * 101, 0), ("文", -1)]:
            with self.subTest(query=query, offset=offset), self.assertRaises(HTTPException) as caught:
                search(book, query, offset)
            self.assertEqual(caught.exception.status_code, 422)
