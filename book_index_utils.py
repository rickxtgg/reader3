import hashlib
import json
import os
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import List, Optional, Union

if os.name == "nt":
    import msvcrt
else:
    import fcntl


_held_locks = threading.local()


@contextmanager
def file_lock(path: Union[str, Path]):
    """按目标路径跨进程互斥，同一线程可重入。临界区内只做同步操作。"""
    # 数据文件会被原子替换，需锁住独立且不随替换/解锁而删除的文件。
    lock_path = Path(str(path) + ".lock").resolve()
    key = (os.getpid(), lock_path)
    if not hasattr(_held_locks, "keys"):
        _held_locks.keys = set()
    if key in _held_locks.keys:
        yield
        return
    with lock_path.open("a+b") as lock:
        if os.name == "nt":
            lock.seek(0)
            while True:
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except PermissionError:
                    time.sleep(0.02)
        else:
            fcntl.flock(lock, fcntl.LOCK_EX)
        _held_locks.keys.add(key)
        try:
            yield
        finally:
            _held_locks.keys.remove(key)
            if os.name == "nt":
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock, fcntl.LOCK_UN)


def file_version(path: Union[str, Path]) -> tuple:
    """导入期间核对输入和输出是否还是原来的文件，不重复读取大文件。"""
    stat = os.stat(path)
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def norm_path(path: str) -> str:
    try:
        return os.path.normcase(os.path.normpath(os.path.abspath(path)))
    except Exception:
        return path


def clean_path(path: str) -> str:
    path = str(path or "").strip()
    if path.startswith("& '") and path.endswith("'"):
        path = path[3:-1]
    elif path.startswith('& "') and path.endswith('"'):
        path = path[3:-1]
    elif path.startswith("&'") and path.endswith("'"):
        path = path[2:-1]
    elif path.startswith('&"') and path.endswith('"'):
        path = path[2:-1]
    elif (path.startswith('"') and path.endswith('"')) or (path.startswith("'") and path.endswith("'")):
        path = path[1:-1]
    return path.strip()


def write_json_atomic(path: Path, data: object) -> None:
    """只有在完整写入后才替换原文件。临时文件必须和目标位于同一文件系统。"""
    tmp = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, prefix=f".{path.name}.", delete=False
    )
    tmp_path = Path(tmp.name)
    try:
        with tmp:
            json.dump(data, tmp, ensure_ascii=False, indent=2)
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def read_book_index(path: Path) -> dict:
    """命令行和书架登记使用相同的单本书元数据校验。"""
    with path.open(encoding="utf-8") as f:
        index = json.load(f)
    if (not isinstance(index, dict) or not isinstance(index.get("title"), str)
            or type(index.get("chapters")) is not int or index["chapters"] < 0
            or not isinstance(index.get("authors", []), list)
            or not all(isinstance(author, str) for author in index.get("authors", []))):
        raise ValueError(f"书籍元数据格式错误: {path}")
    return index


def _read_entries(path: Path) -> List[dict]:
    with path.open(encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, list) or not all(isinstance(item, dict) for item in data):
        raise ValueError(f"书籍索引格式错误: {path}")
    return data


def load_books_index(index_file: Union[str, Path]) -> List[dict]:
    path = Path(index_file)
    backup = Path(str(path) + ".bak")
    with file_lock(path):
        try:
            return _read_entries(path)
        except FileNotFoundError:
            if not backup.exists():
                return []
        except ValueError:
            if not backup.exists():
                raise
        entries = _read_entries(backup)
        write_json_atomic(path, entries)
        return entries


def save_books_index(index_file: Union[str, Path], entries: List[dict]) -> None:
    path = Path(index_file)
    with file_lock(path):
        if path.exists():
            write_json_atomic(Path(str(path) + ".bak"), load_books_index(path))
        write_json_atomic(path, entries)


def book_entry_key(book_id: object, directory: object):
    """按文件系统的大小写规则识别同一个书籍目录，忽略不可用的旧记录。"""
    if (not isinstance(book_id, str) or not book_id or book_id != os.path.basename(book_id)
            or not isinstance(directory, str) or "\0" in directory):
        return None
    directory = clean_path(directory)
    if not directory:
        return None
    return norm_path(directory), os.path.normcase(book_id)


def split_book_entries(entries: List[dict], book_id: str, directory: str):
    """分离书籍的索引记录。重复项合并自定义字段，冲突时沿用列表中靠前的记录。"""
    key = book_entry_key(book_id, directory)
    if key is None:
        raise ValueError("书籍目录或 ID 无效")
    fields = {}
    remaining = []
    for entry in entries:
        if book_entry_key(entry.get("id"), entry.get("directory", ".")) != key:
            remaining.append(entry)
            continue
        for name, value in entry.items():
            if name not in ("id", "directory", "title"):
                fields.setdefault(name, value)
    return fields, remaining


def add_book_to_index(
    index_file: Union[str, Path],
    book_id: str,
    directory: str,
    title: str = "",
    *,
    dedupe_by_directory: bool = False,
    prepend: bool = False,
    extra_fields: Optional[dict] = None,
) -> None:
    with file_lock(index_file):
        entries = load_books_index(index_file)
        if dedupe_by_directory:
            fields, entries = split_book_entries(entries, book_id, directory)
            item = {**fields, **(extra_fields or {}), "id": book_id, "directory": directory, "title": title}
            if prepend:
                entries.insert(0, item)
            else:
                entries.append(item)
        else:
            for entry in entries:
                if entry.get("id") == book_id:
                    entry["directory"] = directory
                    if title:
                        entry["title"] = title
                    break
            else:
                entries.append({"id": book_id, "directory": directory, "title": title})
        save_books_index(index_file, entries)


def fit_import_stem(name: str) -> str:
    """只截短过长的文件名，为编号和扩展名留出空间，保留书名元数据。"""
    # NTFS 按 UTF-16 代码单元计长，常见 Unix 文件系统按字节计长。
    encoding, unit = ("utf-16-le", 2) if os.name == "nt" else ("utf-8", 1)
    encoded = name.encode(encoding)
    if len(encoded) <= 230 * unit:
        return name
    digest = hashlib.sha256(encoded).hexdigest()[:12]
    return encoded[:120 * unit].decode(encoding, errors="ignore") + "_" + digest
