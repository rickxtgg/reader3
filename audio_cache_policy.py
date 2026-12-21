"""电脑端朗读音频的磁盘上限和一次性清理。所有变更共用 .cache 锁。"""
import hashlib
import os
import re
import secrets
import stat
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import NamedTuple

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from book_index_utils import file_lock, write_json_atomic


_MB = 1024 ** 2
_FILE = re.compile(r"[0-9a-f]{32}\.wav")
_PREVIEW_KEY = secrets.token_bytes(32)


class Limit(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    max_mb: int = Field(ge=0, le=1_048_576)


class Preview(Limit):
    older_days: int = Field(ge=0, le=36_500)


class Apply(Preview):
    token: str = Field(pattern=r"^[0-9a-f]{64}$")


def _link(info):
    # Windows 的目录联接和其他重解析点也不应作为缓存目录。
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _check(path: Path, directory=False):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if _link(info) or not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode):
        raise HTTPException(503, "缓存路径不是普通文件或目录，请检查权限及符号链接")
    return True


def readable(path: Path):
    return _check(path.parent, directory=True) and _check(path)


@contextmanager
def locked(root: Path):
    _check(root, directory=True)
    _check(root / ".cache.lock")
    with file_lock(root / ".cache"):
        yield


def _limit(root: Path):
    policy = root / "policy.json"
    if not _check(policy):
        return 0
    try:
        return Limit.model_validate_json(policy.read_bytes()).max_mb
    except ValueError as exc:
        raise HTTPException(503, "缓存容量设置文件损坏，已保留原文件") from exc


class _Entry(NamedTuple):
    mtime: int
    name: str
    size: int
    inode: int


def _entries(root: Path, *, verify=False):
    with os.scandir(root) as entries:
        for entry in entries:
            if not _FILE.fullmatch(entry.name):
                continue
            try:
                # Windows 的 DirEntry.stat 没有文件编号。仅预览与确认时读取完整版本。
                info = os.lstat(entry.path) if verify else entry.stat(follow_symlinks=False)
            except FileNotFoundError:
                continue
            if stat.S_ISREG(info.st_mode) and not _link(info):
                yield _Entry(info.st_mtime_ns, entry.name, info.st_size, info.st_ino)


def _trim(rows, limit, older_days=0, *, reserved=0):
    """先排除过期或单条就超过上限的音频，剩余按生成时间留新去旧。"""
    cutoff = time.time_ns() - older_days * 86_400_000_000_000 if older_days else None
    victims, keep = [], []
    size = reserved
    for row in rows:
        if ((cutoff is not None and row.mtime < cutoff)
                or (limit is not None and row.size > limit)):
            victims.append(row)
        else:
            size += row.size
            keep.append(row)
    if limit is not None and size > limit:
        for row in sorted(keep):
            victims.append(row)
            size -= row.size
            if size <= limit:
                break
    return victims


def save(path: Path, data: bytes):
    root = path.parent
    if not _check(root, directory=True):
        root.mkdir(exist_ok=True)
    # 不让慢速临时文件写入阻塞正在播放的读请求。
    tmp = tempfile.NamedTemporaryFile(dir=root, delete=False)
    try:
        with tmp:
            tmp.write(data)
        with locked(root):
            _check(path)
            limit = _limit(root) * _MB
            if limit and len(data) > limit:
                return False
            os.replace(tmp.name, path)
            if limit:
                # 新写入的文件优先保留，原键被替换时只计一次。
                others = (row for row in _entries(root) if row.name != path.name)
                for row in _trim(others, limit, reserved=len(data)):
                    (root / row.name).unlink(missing_ok=True)
        return True
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def clear(root: Path):
    if _check(root, directory=True):
        with locked(root):
            for row in _entries(root):
                (root / row.name).unlink(missing_ok=True)


def stats(root: Path):
    count = size = maximum = 0
    if _check(root, directory=True):
        maximum = _limit(root)
        for row in _entries(root):
            count += 1
            size += row.size
    return {"count": count, "total_size": size, "total_size_mb": round(size / _MB, 2),
            "max_mb": maximum, "path": str(root.absolute())}


def preview(root: Path, data: Preview):
    exists = _check(root, directory=True)
    maximum = _limit(root) if exists else 0
    rows = sorted(_entries(root, verify=True)) if exists else []
    victims = _trim(rows, data.max_mb * _MB or None, data.older_days)
    # 只接受本进程给出的预览，复核输入、旧上限、每个文件版本及刚跨过天数界线的音频。
    digest = hashlib.blake2b(key=_PREVIEW_KEY, digest_size=32)
    digest.update(repr((maximum, data.max_mb, data.older_days)).encode())
    for row in rows:
        digest.update(repr(row).encode())
    for row in victims:
        digest.update(row.name.encode())
    return {
        "count": len(rows), "total_size": sum(row.size for row in rows),
        "max_mb": data.max_mb, "older_days": data.older_days,
        "remove_count": len(victims), "remove_size": sum(row.size for row in victims),
        "token": digest.hexdigest(),
    }, victims


def apply(root: Path, data: Apply):
    if not _check(root, directory=True):
        root.mkdir(exist_ok=True)
    with locked(root):
        result, victims = preview(root, data)
        if not secrets.compare_digest(result.pop("token"), data.token):
            raise HTTPException(409, "缓存或设置已变化，请重新预览")
        # 天数仅用于本次清理。策略写入失败时保留全部音频。
        write_json_atomic(root / "policy.json", {"max_mb": data.max_mb})
        try:
            for row in victims:
                (root / row.name).unlink()
        except OSError as exc:
            raise HTTPException(503, "容量设置已保存，但部分音频未清理，请重新预览") from exc
        result["count"] -= result["remove_count"]
        result["total_size"] -= result["remove_size"]
        return {"success": True, **result}
