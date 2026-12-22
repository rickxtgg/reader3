"""手动阅读的跨设备位置，独立于朗读进度和本机浏览器的书签。"""
import hashlib
import time
import uuid
from pathlib import Path
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from book_index_utils import file_lock, write_json_atomic


DeviceID = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
Ratio = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
MAX_DEVICES = 12


class Anchor(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    device_id: DeviceID
    device_type: Literal["desktop", "phone", "tablet"]
    chapter_index: int = Field(ge=0)
    chapter_href: str = Field(max_length=4096)
    paragraph_index: int | None = Field(default=None, ge=0, le=10_000_000)
    offset: Ratio = 0
    scroll: Ratio
    read_at: int = Field(default=0, ge=0, le=9_007_199_254_740_991)


class Update(Anchor):
    book_id: str = Field(min_length=1, max_length=512)
    directory: str = Field(min_length=1, max_length=32768)
    progress_key: str = Field(min_length=1, max_length=34000)


class Position(Anchor):
    revision: str
    updated_at: float = Field(ge=0, allow_inf_nan=False)
    record_id: DeviceID

    def public(self):
        return self.model_dump(exclude={"device_id", "read_at", "chapter_href", "revision"})


_records = TypeAdapter(dict[DeviceID, list[Position]])


def book_key(storage_key: str) -> str:
    return hashlib.sha256(storage_key.encode("utf-8")).hexdigest()[:32]


def _read(path: Path):
    try:
        return _records.validate_json(path.read_bytes())
    except FileNotFoundError:
        return {}
    except ValueError as exc:
        # 损坏的记录不能被一次新的进度覆盖，仍可使用浏览器本机续读。
        raise HTTPException(503, "跨设备阅读记录暂时不可用") from exc


def save(path: Path, storage_key: str, update: Update, chapter: int, revision: str) -> None:
    key = book_key(storage_key)
    with file_lock(path):
        records = _read(path)
        rows = records.get(key, [])
        previous = next((row for row in rows if row.device_id == update.device_id), None)
        now = time.time()
        # 只在同一浏览器内比较滚动时间，避免迟到的旧标签页请求覆盖新位置。
        # 设备校时后允许重新记录，跨设备排序始终使用服务端接收顺序。
        if (previous and update.read_at and previous.read_at > update.read_at
                and now - previous.updated_at < 300):
            return
        fields = update.model_dump(include=set(Anchor.model_fields))
        fields["chapter_index"] = chapter
        # 同一次滚动的重试不应把另一台刚刚读过的设备挤到后面。
        if (previous and update.read_at and previous.revision == revision
                and previous.model_dump(include=set(Anchor.model_fields)) == fields):
            return
        current = Position(**fields, updated_at=now, revision=revision,
                           record_id=previous.record_id if previous else uuid.uuid4().hex)
        others = [row for row in rows if row.device_id != update.device_id]
        records[key] = [current, *others[:MAX_DEVICES - 1]]
        write_json_atomic(path, _records.dump_python(records, mode="json"))


def latest(path: Path, device_id: str):
    with file_lock(path):
        records = _read(path)
    for key, rows in records.items():
        other = next((row for row in rows if row.device_id != device_id), None)
        if other:
            yield key, other


def lookup(path: Path, storage_key: str, record_id: str):
    if len(record_id) != 32:
        return None
    with file_lock(path):
        rows = _read(path).get(book_key(storage_key), ())
    return next((row for row in rows if row.record_id == record_id), None)
