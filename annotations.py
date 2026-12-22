"""书签、划线与笔记。路由负责核对书库和配对权限，存储只用书籍标识。"""
import time
import uuid
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, TypeAdapter, model_validator

from book_index_utils import file_lock, file_version, write_json_atomic
from reader3 import Book
from reading_positions import Ratio, book_key


RecordID = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
_Color = Literal["yellow", "green", "blue", "pink"]
_Note = Annotated[str, Field(max_length=5000)]
_MAX_SAFE_INT = 9_007_199_254_740_991
_Offset = Annotated[int, Field(ge=0, le=_MAX_SAFE_INT)]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class BookRef(_Model):
    book_id: str = Field(min_length=1, max_length=512)
    directory: str = Field(min_length=1, max_length=32768)
    progress_key: str = Field(min_length=1, max_length=34000)


class _Anchor(_Model):
    kind: Literal["bookmark", "highlight"]
    chapter_index: _Offset
    chapter_href: str = Field(max_length=4096)
    quote: str = Field(max_length=2000)
    start: _Offset
    end: _Offset
    prefix: str = Field(max_length=40)
    suffix: str = Field(max_length=40)
    scroll: Ratio

    @model_validator(mode="after")
    def valid_selection(self):
        if not self.quote:
            if self.kind != "bookmark" or self.start or self.end or self.prefix or self.suffix:
                raise ValueError("只有无文字的书签可以省略摘录")
        # DOM Range 使用 UTF-16 偏移，一个 emoji 可能占用两个位置。
        elif not self.quote.strip() or self.end - self.start != len(self.quote.encode("utf-16-le")) // 2:
            raise ValueError("摘录与选区不匹配")
        return self


class Create(BookRef, _Anchor):
    prefix: str = Field(default="", max_length=40)
    suffix: str = Field(default="", max_length=40)
    scroll: Ratio = 0
    color: _Color = "yellow"
    note: _Note = ""


class _Identity(_Model):
    id: RecordID
    version: int = Field(ge=1, le=_MAX_SAFE_INT)


class Remove(BookRef, _Identity):
    pass


class Edit(BookRef, _Identity):
    color: _Color
    note: _Note


class _Item(_Anchor, _Identity):
    model_config = ConfigDict(frozen=True)
    chapter_title: str
    color: _Color
    note: _Note
    updated_at: float = Field(ge=0, allow_inf_nan=False)


def _unique_ids(records):
    for rows in records.values():
        if len({row.id for row in rows}) != len(rows):
            raise ValueError("记录编号重复")
    return records


Records = Annotated[dict[RecordID, list[_Item]], AfterValidator(_unique_ids)]
_records = TypeAdapter(Records)


@lru_cache(maxsize=1)
def _snapshot(path: Path, version: tuple):
    # 版本包含文件标识和修改时间，另一进程原子替换后自动失效。
    return _records.validate_json(path.read_bytes())


@contextmanager
def locked_records(path: Path):
    """锁内读取完整快照。所有写入方复制受影响的列表，避免改动缓存。"""
    try:
        with file_lock(path):
            try:
                records = _snapshot(path.resolve(), file_version(path))
            except FileNotFoundError:
                records = {}
            except ValueError as exc:
                raise HTTPException(503, "书签和笔记文件损坏，已保留原文件") from exc
            yield records
    except OSError as exc:
        raise HTTPException(503, "书签和笔记暂时无法读写，请稍后重试") from exc


def save_records(path: Path, records: Records):
    """在 locked_records 的临界区内一次性提交所有书的变更。"""
    write_json_atomic(path, _records.dump_python(records, mode="json"))


def _write(path, records, key, rows):
    # 保持快照只读。即使磁盘写入失败，也不会让未保存的记录出现在下一次读取中。
    updated = records.copy()
    if rows:
        updated[key] = rows
    else:
        del updated[key]
    save_records(path, updated)


def _chapter(book: Book, anchor: _Anchor, moved=None) -> int | None:
    index, href = anchor.chapter_index, anchor.chapter_href
    if index < len(book.spine) and book.spine[index].href == href:
        return index
    # 章节顺序变化时只接受唯一匹配，缺失或重名的章节仍保留原笔记。
    if not href:
        return None
    if moved is None:
        moved = {}
    if not moved:
        for i, chapter in enumerate(book.spine):
            moved[chapter.href] = None if chapter.href in moved else i
    return moved.get(href)


def _title(book, index):
    title = book.spine[index].title
    return title if isinstance(title, str) and title.strip() else f"第 {index + 1} 节"


def _public(book, row, index):
    item = row.model_dump()
    item["chapter_index"] = index
    if index is not None:
        item["chapter_title"] = _title(book, index)
    return item


def list_items(path: Path, storage_key: str, book: Book, chapter_index: int | None = None) -> list[dict]:
    with locked_records(path) as records:
        rows = records.get(book_key(storage_key), [])
    result = []
    moved = {}
    for row in rows:
        if chapter_index is not None and row.kind != "highlight":
            continue
        index = _chapter(book, row, moved)
        if chapter_index is None or chapter_index == index:
            result.append(_public(book, row, index))
    return result


def selection_key(anchor: _Anchor):
    # 带摘录的标记由原文位置确定。无文字的图片书签须区分滚动比例。
    return (anchor.kind, anchor.chapter_href, anchor.start, anchor.end, anchor.quote,
            None if anchor.quote else anchor.scroll)


def create(path: Path, storage_key: str, book: Book, data: Create) -> dict:
    index = _chapter(book, data)
    if index is None:
        raise HTTPException(409, "章节已变更，请重新打开书籍")
    key = book_key(storage_key)
    with locked_records(path) as records:
        rows = records.get(key, [])
        selection = selection_key(data)
        for row in rows:
            # 重试和重复点击均返回现有记录，不回滚其他设备编辑过的笔记。
            if selection_key(row) == selection and _chapter(book, row) == index:
                return _public(book, row, index)
        fields = data.model_dump(include=set(_Anchor.model_fields))
        fields["chapter_index"] = index
        item = _Item(**fields, id=uuid.uuid4().hex, version=1, updated_at=time.time(),
                     chapter_title=_title(book, index), color=data.color, note=data.note)
        _write(path, records, key, [item, *rows])
        return _public(book, item, index)


def _find(rows, data):
    for i, row in enumerate(rows):
        if row.id == data.id:
            if row.version != data.version:
                raise HTTPException(409, "这条记录已更新，请刷新后重试")
            return i
    raise HTTPException(404, "这条记录已不存在")


def edit(path: Path, storage_key: str, book: Book, data: Edit) -> dict:
    key = book_key(storage_key)
    with locked_records(path) as records:
        rows = records.get(key, []).copy()
        row = rows.pop(_find(rows, data))
        if row.version == _MAX_SAFE_INT:
            raise HTTPException(409, "这条记录的版本号已达到上限")
        item = row.model_copy(update={"color": data.color, "note": data.note,
                                      "version": row.version + 1, "updated_at": time.time()})
        rows.insert(0, item)
        _write(path, records, key, rows)
        return _public(book, item, _chapter(book, item))


def remove(path: Path, storage_key: str, data: Remove) -> dict:
    key = book_key(storage_key)
    with locked_records(path) as records:
        rows = records.get(key, []).copy()
        rows.pop(_find(rows, data))
        _write(path, records, key, rows)
        return {"success": True}
