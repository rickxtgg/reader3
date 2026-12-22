"""电脑和配对入口共用的搜索、批注及书库笔记本。各入口负责书籍解析和权限检查。"""
import asyncio
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

import annotations
import book_search
from reading_positions import book_key

ANNOTATIONS_FILE = Path("annotations.json")


class Search(annotations.BookRef):
    query: str = Field(min_length=1, max_length=100)
    offset: int = Field(default=0, ge=0)


class Listing(annotations.BookRef):
    chapter_index: int | None = Field(default=None, ge=0)


class NotebookQuery(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    query: str = Field(default="", max_length=100)
    kind: Literal["all", "bookmark", "highlight", "note"] = "all"
    book: Literal[""] | annotations.RecordID = ""
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=40, ge=1, le=100)
    export: bool = False


class Locate(annotations.BookRef):
    id: annotations.RecordID


_NOTEBOOK_FIELDS = {
    "id", "kind", "note", "quote", "color", "chapter_title", "chapter_index",
    "chapter_href", "updated_at", "start", "scroll",
}


def _compact(text):
    return "".join(text.replace("\ufeff", " ").split()).casefold()


def _notebook(shelf, lan: bool, data: NotebookQuery):
    # 只读已校验的快照。扫书架和筛选时不占用写锁，也不逐本加载正文。
    offset = 0 if data.export else data.offset
    with annotations.locked_records(ANNOTATIONS_FILE) as records:
        if not records:
            return {"books": [], "total": 0, "offset": offset, "items": []}

    needle = _compact(data.query)
    books, matches = {}, []
    # 从当前书架匹配记录，已移出的书即使有旧记录也不能通过筛选或导出访问。
    for book in shelf():
        key = book_key(book["progress_key"])
        rows = records.get(key)
        if not rows or key in books:
            continue
        books[key] = {
            "key": key, "book_id": book["id"], "count": len(rows),
            "title": book["title"], "author": book["author"],
            "progress_key": key if lan else book["progress_key"],
            "directory": key if lan else book["location"],
        }
        if data.book and data.book != key:
            continue
        whole = not needle or needle in _compact(book["title"]) or needle in _compact(book["author"])
        for row in rows:
            if data.kind == "note":
                if not row.note.strip():
                    continue
            elif data.kind not in ("all", row.kind):
                continue
            if whole or any(needle in _compact(value) for value in (row.note, row.quote, row.chapter_title)):
                matches.append((key, row))

    # 同一时间戳下的顺序不受书架遍历顺序影响，翻页不会漏项。只序列化选中的一页。
    matches.sort(key=lambda pair: (-pair[1].updated_at, pair[0], pair[1].id))
    page = matches if data.export else matches[offset:offset + data.limit]
    items = [dict(book=key, **row.model_dump(include=_NOTEBOOK_FIELDS)) for key, row in page]
    return {"books": list(books.values()), "total": len(matches), "offset": offset, "items": items}


def install(app, resolve, shelf=None, *, lan=False):
    # 查询和笔记均走 JSON 请求体，避免进入浏览历史和服务器访问日志。
    router = APIRouter(prefix="/api")

    @router.post("/book/search")
    async def search(data: Search, response: Response):
        response.headers["Cache-Control"] = "no-store"
        _, book, _ = resolve(data)
        return await asyncio.to_thread(book_search.search, book, data.query, data.offset)

    @router.post("/annotations/list")
    async def listing(data: Listing, response: Response):
        response.headers["Cache-Control"] = "no-store"
        key, book, _ = resolve(data)
        # 翻章只取本章的划线，打开书签和笔记面板才需要全书记录。
        rows = await asyncio.to_thread(annotations.list_items, ANNOTATIONS_FILE, key, book, data.chapter_index)
        return {"items": rows}

    @router.post("/annotations/create")
    async def create(data: annotations.Create):
        key, book, _ = resolve(data)
        return await asyncio.to_thread(annotations.create, ANNOTATIONS_FILE, key, book, data)

    @router.post("/annotations/edit")
    async def edit(data: annotations.Edit):
        key, book, _ = resolve(data)
        return await asyncio.to_thread(annotations.edit, ANNOTATIONS_FILE, key, book, data)

    @router.post("/annotations/remove")
    async def remove(data: annotations.Remove):
        key, _, _ = resolve(data)
        return await asyncio.to_thread(annotations.remove, ANNOTATIONS_FILE, key, data)

    if shelf is not None:
        @router.post("/annotations/notebook")
        def notebook(data: NotebookQuery):
            # 导出可能包含大量记录。扫描、筛选和一次性 JSON 编码都在工作线程进行。
            return JSONResponse(_notebook(shelf, lan, data), headers={"Cache-Control": "no-store"})

        @router.post("/annotations/locate")
        async def locate(data: Locate, response: Response):
            response.headers["Cache-Control"] = "no-store"
            # 仅在跳回原文时，按最新版本重新匹配章节；旧书号和旧位置不直接用于跳转。
            key, book, _ = resolve(data)
            rows = await asyncio.to_thread(annotations.list_items, ANNOTATIONS_FILE, key, book)
            row = next((item for item in rows if item["id"] == data.id), None)
            if row is None:
                raise HTTPException(404, "这条记录已不存在，请刷新笔记本")
            if row["chapter_index"] is None:
                raise HTTPException(409, "原章节已变更，无法定位。摘录和笔记仍保留在笔记本中")
            return {"chapter_index": row["chapter_index"], "chapter_href": row["chapter_href"]}

    app.include_router(router)
