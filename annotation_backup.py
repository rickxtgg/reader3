"""电脑书库的批注备份与增量恢复。备份使用原书籍键，也保留下架书籍的笔记。"""
import asyncio
import hashlib
import json
import secrets
import uuid
from datetime import date
from typing import Literal

from fastapi import HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

import annotations
import reading_tools
from book_index_utils import file_version


_PREVIEW_KEY = secrets.token_bytes(32)
_NO_STORE = {"Cache-Control": "no-store"}


class _Backup(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    format: Literal["reader3.annotations"]
    version: int = Field(ge=1, le=1)
    records: annotations.Records


class _Preview(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    backup: _Backup


class _Apply(_Preview):
    token: str = Field(pattern=r"^[0-9a-f]{64}$")


def _unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("备份字段重复")
    return fields


def _download():
    with annotations.locked_records(reading_tools.ANNOTATIONS_FILE) as records:
        backup = _Backup(format="reader3.annotations", version=1, records=records)
    filename = f"reader3-annotations-{date.today().isoformat()}.json"
    return Response(backup.model_dump_json(), media_type="application/json", headers={
        **_NO_STORE, "Content-Disposition": f'attachment; filename="{filename}"',
        "X-Content-Type-Options": "nosniff",
    })


def _position(row):
    # 不读取书籍正文，也不猜测换版后重名章节的位置。
    return row.chapter_index, annotations.selection_key(row)


def _plan(current, incoming):
    additions = {}
    added = duplicates = conflicts = 0
    for key, rows in incoming.items():
        stored = current.get(key, ())
        by_id = {row.id: row for row in stored}
        by_position = {_position(row): row for row in stored}
        for row in rows:
            position = _position(row)
            existing = by_id.get(row.id) or by_position.get(position)
            if existing is None:
                additions.setdefault(key, []).append(row)
                by_position[position] = row
                added += 1
            elif (position == _position(existing)
                  and row.note == existing.note and row.color == existing.color):
                duplicates += 1
            else:
                conflicts += 1
    return additions, {
        "books": len(incoming), "total": added + duplicates + conflicts,
        "added": added, "duplicates": duplicates, "conflicts": conflicts,
    }


def _restore(body, apply):
    try:
        # 直接捕获输入错误，避免默认的校验错误响应回显摘录、笔记或其他文件内容。
        payload = json.loads(body, object_pairs_hook=_unique_fields)
        data = (_Apply if apply else _Preview).model_validate(payload)
    except (ValueError, RecursionError, OverflowError) as exc:
        raise HTTPException(422, "备份文件格式或版本不正确，请选择 Reader3 导出的笔记备份") from exc

    path = reading_tools.ANNOTATIONS_FILE
    digest = hashlib.blake2b(key=_PREVIEW_KEY, digest_size=32)
    digest.update(data.backup.model_dump_json().encode("utf-8"))
    with annotations.locked_records(path) as current:
        # 所有写入均为原子替换。锁内复核与读取快照相同的文件版本，再一次性合并。
        try:
            version = file_version(path)
        except FileNotFoundError:
            version = None
        digest.update(repr(version).encode("ascii"))
        token = digest.hexdigest()
        if apply and not secrets.compare_digest(data.token, token):
            raise HTTPException(409, "笔记或备份已变化，请重新预览")
        additions, summary = _plan(current, data.backup.records)
        if not apply:
            summary["token"] = token
        elif additions:
            updated = current.copy()
            for key, rows in additions.items():
                # 旧标签页可能保留已删除记录的编辑器，恢复项换新编号以免误改或误删。
                restored = [row.model_copy(update={"id": uuid.uuid4().hex, "version": 1}) for row in rows]
                updated[key] = sorted([*current.get(key, ()), *restored],
                                      key=lambda row: row.updated_at, reverse=True)
            annotations.save_records(path, updated)
    return JSONResponse(summary, headers=_NO_STORE)


def install(app):
    app.get("/api/annotations/backup")(_download)

    async def restore(request, apply):
        if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
            raise HTTPException(415, "请以 JSON 格式提交备份")
        return await asyncio.to_thread(_restore, await request.body(), apply)

    @app.post("/api/annotations/restore/preview")
    async def preview(request: Request):
        return await restore(request, False)

    @app.post("/api/annotations/restore/apply")
    async def apply(request: Request):
        return await restore(request, True)
