"""在单本书的纯文本中按阅读顺序查找，结果只包含当前页的上下文。"""
import re
from itertools import islice

from bs4 import BeautifulSoup
from fastapi import HTTPException

from reader3 import Book, ChapterContent, clean_html_content, extract_plain_text


PAGE_SIZE = 40
CONTEXT = 32


def _plain_text(chapter: ChapterContent) -> str:
    # DOM 的空白规则也包含 U+FEFF。只有 BOM 的缓存同样需要回退到 HTML。
    text = (chapter.text or "").replace("\ufeff", " ")
    if not text or text.isspace():
        # 部分旧书未保存纯文本。只在缺失时才解析 HTML，避免每次搜索重新解析全书。
        soup = clean_html_content(BeautifulSoup(chapter.content, "html.parser"))
        body = soup.body
        if body is None:
            # 与导入时相同，旧 HTML 可以省略 body，甚至把正文留在未闭合的 head 中。
            body = soup.html or soup
            for head in body.find_all("head", recursive=False):
                head.unwrap()
            for tag in body.find_all(["title", "meta", "link", "base"], recursive=False):
                tag.decompose()
        text = extract_plain_text(body).replace("\ufeff", " ")
    return text


def _fold_ascii(value: str) -> str:
    # UTF-8 中多字节字符不含 ASCII 字节。只折叠 A-Z，避免 Unicode 小写转换改变字符数。
    return value.encode("utf-8").lower().decode("utf-8")


def _page_spans(text: str, compact: str, needle: str, first: int, stop: int):
    """在去空白文本中定位，再单向扫描空白区间，映射回原文，避免为每个字建立索引。"""
    gaps = re.finditer(r"\s+", text)
    gap = next(gaps, None)
    removed = 0

    def original(index):
        nonlocal gap, removed
        while gap and gap.start() <= index + removed:
            removed += gap.end() - gap.start()
            gap = next(gaps, None)
        return index + removed

    hits = re.finditer(re.escape(needle), compact)
    for hit in islice(hits, first, stop):
        yield original(hit.start()), original(hit.end() - 1) + 1


def search(book: Book, query: str, offset: int = 0) -> dict:
    """offset 为全书跳过的匹配数，occurrence 为当前章节内从零开始的匹配序号。"""
    if not isinstance(query, str) or len(query) > 100:
        raise HTTPException(422, "搜索词最多 100 个字")
    if type(offset) is not int or offset < 0:
        raise HTTPException(422, "搜索偏移量必须是非负整数")
    needle = "".join(query.replace("\ufeff", " ").split())
    if not needle:
        raise HTTPException(422, "请输入搜索词")
    fold = bool(re.search("[A-Za-z]", needle))
    if fold:
        needle = _fold_ascii(needle)

    total = 0
    results = []
    for index, chapter in enumerate(book.spine):
        text = _plain_text(chapter)
        # 导入时在行内标签间插入的空格不影响查找，正文定位采用相同的规则。
        compact = "".join(text.split())
        if fold:
            compact = _fold_ascii(compact)
        count = compact.count(needle)
        first = max(0, offset - total)
        total += count
        if first >= count or len(results) == PAGE_SIZE:
            continue

        stop = min(count, first + PAGE_SIZE - len(results))
        title = chapter.title.strip() if isinstance(chapter.title, str) else ""
        spans = _page_spans(text, compact, needle, first, stop)
        for occurrence, (start, end) in enumerate(spans, first):
            results.append({
                "chapter_index": index,
                "chapter_title": title[:120] or f"第 {index + 1} 节",
                "before": text[max(0, start - CONTEXT):start],
                "match": text[start:end],
                "after": text[end:end + CONTEXT],
                "occurrence": occurrence,
            })
    return {"total": total, "results": results}
