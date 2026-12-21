"""电脑和配对入口共用的书内搜索及批注接口。书籍解析和权限检查由各入口负责。"""
import asyncio
from pathlib import Path

from fastapi import APIRouter, Response
from pydantic import Field

import annotations
import book_search

ANNOTATIONS_FILE = Path("annotations.json")


class Search(annotations.BookRef):
    query: str = Field(min_length=1, max_length=100)
    offset: int = Field(default=0, ge=0)


class Listing(annotations.BookRef):
    chapter_index: int | None = Field(default=None, ge=0)


def install(app, resolve):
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

    app.include_router(router)
