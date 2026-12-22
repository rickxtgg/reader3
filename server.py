"""
EPUB 阅读器 Web 服务
"""

import os
import copy
import json
import asyncio
import tempfile
import re
import uuid
import shutil
import subprocess
import concurrent.futures
from concurrent.futures.process import BrokenProcessPool
import filecmp
import gzip
import hashlib
import time
import base64
import ctypes
import threading
import mimetypes
import math
from pathlib import Path
from typing import Optional, List, Dict, Any
from collections import OrderedDict
from dataclasses import dataclass
from contextlib import asynccontextmanager, contextmanager, nullcontext
from shutil import which
from stat import S_ISREG
from urllib.parse import quote, unquote, urlencode, urlparse

import httpx
import uvicorn
from bs4 import BeautifulSoup
from fastapi import FastAPI, Request, HTTPException, Query, UploadFile, File, Form, Body
from fastapi.responses import HTMLResponse, FileResponse, RedirectResponse, StreamingResponse, Response
from fastapi.templating import Jinja2Templates
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import GZipMiddleware

import annotation_backup
import audio_cache_policy
import reading_positions
import reading_tools
from book_index_utils import add_book_to_index as shared_add_book_to_index
from book_index_utils import book_entry_key as _book_seen_key, split_book_entries
from book_index_utils import clean_path, file_lock, file_version, fit_import_stem, read_book_index, write_json_atomic
from book_index_utils import load_books_index as shared_load_books_index
from book_index_utils import norm_path as shared_norm_path
from book_index_utils import save_books_index as shared_save_books_index
from reader3 import PARSER_REVISION, Book, OutputConflictError, _lookup_image, chapter_title_from_toc, process_epub, source_digest

app = FastAPI()
APP_DIR = Path(__file__).resolve().parent
templates = Jinja2Templates(directory=APP_DIR / "templates")

def _asset_version(stat):
    return f"{stat.st_mtime_ns:x}-{stat.st_size:x}"


def asset_url(path: str):
    return f"/static/{path}?v={_asset_version((APP_DIR / 'static' / path).stat())}"


class ReaderAssets(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        stat = getattr(response, "stat_result", None)
        version = Request(scope).query_params.get("v")
        if (stat and path.endswith((".js", ".css")) and version == _asset_version(stat)):
            response.headers["Cache-Control"] = "private, max-age=31536000, immutable"
        return response


def install_assets(application):
    assets = ReaderAssets(directory=APP_DIR / "static")
    # 只压缩静态文件，避免改变流式朗读音频的分块与延迟。
    application.mount("/static", GZipMiddleware(assets, minimum_size=1024, compresslevel=5), name="static")


templates.env.globals["asset_url"] = asset_url
install_assets(app)

"""
模块结构:
1. 配置管理与全局常量
2. 书籍索引与目录管理
3. 导入任务与进度查询
4. 书籍缓存与封面索引
5. 书库视图与阅读路由
6. 备份区与删除/恢复操作
7. TTS 配置、参考音频与朗读进度
8. TTS 引擎代理与 HTTP 客户端
9. TTS 合成实现 (Edge / GPT-SoVITS / Index-TTS)
"""

# === 配置管理 ===

CONFIG_FILE = "config.json"
READING_POSITIONS_FILE = Path("reading_positions.json")
DEFAULT_CONFIG = {
    "book_directories": ["."],
    "tts": {
        "default_engine": "edge",
        "edge": {
        "voice": "zh-CN-XiaoxiaoNeural",
        "rate": "+0%",
        "volume": "+0%",
        "pitch": "+0Hz"
        },
        "gptsovits": {
        "api_url": "http://127.0.0.1:9880",
        "text_lang": "zh",
        "ref_audio_path": "",
        "prompt_text": "",
        "prompt_lang": "zh",
        "top_k": 5,
        "top_p": 1,
        "temperature": 1,
        "text_split_method": "cut5",
        "batch_size": 1,
        "batch_threshold": 0.75,
        "split_bucket": True,
        "speed_factor": 1.0,
        "streaming_mode": True,
        "seed": -1,
        "parallel_infer": True,
        "repetition_penalty": 1.35
        },
        "indextts": {
            "api_url": "http://127.0.0.1:9881",
            "spk_audio_prompt": "",
            "emo_audio_prompt": "",
            "emo_alpha": 1.0,
            "emo_vector": None,
            "use_emo_text": False,
            "emo_text": "",
            "use_random": False,
            "output_format": "wav",
            "audio_bitdepth": "int16",
            "max_text_tokens_per_segment": 120,
            "interval_silence_ms": 200,
            "resume_project": True,
            "split_bucket": True,
            "bucket_threshold": 0.75,
            "do_sample": True,
            "top_p": 0.8,
            "top_k": 30,
            "temperature": 0.8,
            "length_penalty": 0.0,
            "num_beams": 3,
            "repetition_penalty": 10.0,
            "max_mel_tokens": 1500
        },
        "saved_refs": [],
        "preload_count": -1
    },
    "reading_progress": {},
    "reading_progress_save_interval": 3.0,
    "import_jobs_max": 500,
    "cache": {"max_books": 10},
}


def _merge_config_defaults(config: dict, defaults: dict = DEFAULT_CONFIG) -> dict:
    """递归补齐旧配置缺失的字段，各份配置独立持有默认值。"""
    for key, value in defaults.items():
        if key not in config:
            config[key] = copy.deepcopy(value)
        elif isinstance(value, dict) and isinstance(config[key], dict):
            _merge_config_defaults(config[key], value)
        elif isinstance(value, (dict, list)) and not isinstance(config[key], type(value)):
            config[key] = copy.deepcopy(value)
    return config


_config_lock = threading.RLock()


def _read_config(path: Path) -> dict:
    with path.open(encoding="utf-8") as f:
        config = json.load(f)
    if not isinstance(config, dict):
        raise ValueError(f"配置格式错误: {path}")
    return config


def load_config() -> dict:
    """优先读取主配置，只有主配置和备份都不存在时才创建默认配置。"""
    path = Path(CONFIG_FILE)
    backup = Path(str(path) + ".bak")
    with _config_lock, file_lock(path):
        try:
            return _merge_config_defaults(_read_config(path))
        except FileNotFoundError:
            if not backup.exists():
                config = copy.deepcopy(DEFAULT_CONFIG)
                write_json_atomic(backup, config)
                write_json_atomic(path, config)
                return config
        except ValueError:
            if not backup.exists():
                raise
        config = _merge_config_defaults(_read_config(backup))
        write_json_atomic(path, config)
        return config


def _config_signature():
    try:
        stat = os.stat(CONFIG_FILE)
    except FileNotFoundError:
        return None
    return stat.st_ino, stat.st_mtime_ns, stat.st_size


def _activate_config(snapshot: dict) -> None:
    global CONFIG, _config_version, BOOK_CACHE_MAX, READING_PROGRESS_SAVE_INTERVAL, IMPORT_JOBS_MAX
    try:
        interval = float(snapshot["reading_progress_save_interval"])
        if not 0 <= interval <= threading.TIMEOUT_MAX:
            raise ValueError
    except (TypeError, ValueError, OverflowError):
        interval = DEFAULT_CONFIG["reading_progress_save_interval"]
    snapshot["reading_progress_save_interval"] = interval
    for section, key, fallback in ((snapshot, "import_jobs_max", 500), (snapshot["cache"], "max_books", 10)):
        try:
            section[key] = max(0, int(section[key]))
        except (TypeError, ValueError, OverflowError):
            section[key] = fallback
    BOOK_CACHE_MAX = snapshot["cache"]["max_books"]
    READING_PROGRESS_SAVE_INTERVAL = interval
    IMPORT_JOBS_MAX = snapshot["import_jobs_max"]
    CONFIG = snapshot
    _config_version = _config_signature()


def _merge_pending_progress(snapshot: dict) -> None:
    # 本进程的旧定时任务不能覆盖其他进程稍后保存的同一本书。
    progress = snapshot["reading_progress"]
    for key, pending in _pending_progress.items():
        saved = progress.get(key)
        timestamp = saved.get("updated_at", 0) if isinstance(saved, dict) else 0
        if not isinstance(timestamp, (int, float)) or timestamp <= pending["updated_at"]:
            progress[key] = pending


def _current_config() -> dict:
    """另一个服务替换配置后按需重读，同时保留本机未刷盘的进度。"""
    with _config_lock:
        if _config_signature() != _config_version:
            with file_lock(CONFIG_FILE):
                snapshot = load_config()
                _merge_pending_progress(snapshot)
                _activate_config(snapshot)
        return CONFIG


@contextmanager
def _edit_config():
    """在同一把文件锁下读取、修改及提交，失败时保留未提交的进度。"""
    global _last_reading_progress_save, _progress_timer
    path = Path(CONFIG_FILE)
    with _config_lock, file_lock(path):
        previous = load_config()
        snapshot = copy.deepcopy(previous)
        yield snapshot
        # 配置和进度共用一个文件。已有写入时一并提交，尤其是切换到立即保存时。
        _merge_pending_progress(snapshot)
        if snapshot != previous:
            write_json_atomic(Path(str(path) + ".bak"), previous)
            write_json_atomic(path, snapshot)
        _activate_config(snapshot)
        if _pending_progress:
            _pending_progress.clear()
            _last_reading_progress_save = time.time()
            if _progress_timer is not None:
                _progress_timer.cancel()
                _progress_timer = None


def _save_config_changes(changes: dict) -> None:
    with _edit_config() as snapshot:
        for key, value in changes.items():
            if isinstance(value, dict) and isinstance(snapshot.get(key), dict):
                snapshot[key].update(value)
            else:
                snapshot[key] = value


with file_lock(CONFIG_FILE):
    _activate_config(load_config())

_last_reading_progress_save = 0.0
_pending_progress: Dict[str, dict] = {}
_progress_timer: Optional[threading.Timer] = None


def flush_reading_progress() -> None:
    """把尚未落盘的朗读进度写进配置。重复调用是安全的。"""
    with _config_lock:
        if _pending_progress:
            with _edit_config():
                pass


def _schedule_progress_flush(*, retry: bool = False) -> None:
    global _progress_timer
    if _progress_timer is not None:
        return

    def save():
        global _progress_timer
        with _config_lock:
            if _progress_timer is not timer:
                return
            _progress_timer = None
            try:
                flush_reading_progress()
            except (OSError, ValueError) as exc:
                print(f"后台保存朗读进度失败，将重试: {exc}")
                _schedule_progress_flush(retry=True)

    interval = READING_PROGRESS_SAVE_INTERVAL
    elapsed = max(0, time.time() - _last_reading_progress_save)
    delay = max(1, min(interval, 60)) if retry else max(0.1, interval - elapsed)
    timer = threading.Timer(delay, save)
    timer.daemon = True
    _progress_timer = timer
    timer.start()

# 书籍索引文件（由 start.py 维护）
BOOKS_INDEX_FILE = "books_index.json"
_library_lock = threading.RLock()


def load_books_index() -> List[dict]:
    with _library_lock:
        return shared_load_books_index(BOOKS_INDEX_FILE)

def save_books_index(entries: List[dict]) -> None:
    shared_save_books_index(BOOKS_INDEX_FILE, entries)


def _rollback_books_index(entries: List[dict], *, had_index: bool = True) -> None:
    """持有索引锁时撤销本次写入，避免把尚未提交的记录写进 .bak。"""
    path = Path(BOOKS_INDEX_FILE)
    if not had_index:
        path.unlink(missing_ok=True)
        return
    try:
        write_json_atomic(path, entries)
    except OSError:
        # 磁盘写满时仍可移回 save_books_index 留下的旧索引。
        os.replace(str(path) + ".bak", path)


def _books_index_for_listing() -> List[dict]:
    try:
        entries = load_books_index()
    except (OSError, ValueError) as exc:
        print(f"书籍索引不可用，继续扫描配置的目录: {exc}")
        return []
    # 索引中一条损坏的记录不应遮住其余书籍，也不在读取时改写用户数据。
    visible = []
    for entry in entries:
        book_id = entry.get("id")
        directory = _directory_path(entry.get("directory", "."))
        if directory and _valid_folder_name(book_id):
            visible.append({**entry, "directory": directory})
    return visible


def _disk_book_id(book_id: str, base_dir: str) -> str:
    """Windows 同一路径可有多种拼写，页面和进度沿用磁盘的实际目录名。"""
    if os.name == "nt" and base_dir:
        try:
            name = os.path.basename(os.path.realpath(os.path.join(base_dir, book_id), strict=True))
            if os.path.normcase(name) == os.path.normcase(book_id):
                return name
        except (OSError, ValueError):
            pass
    return book_id


def _cache_key(book_id: str, base_dir: str) -> str:
    return _normp(base_dir) + "|" + os.path.normcase(os.path.basename(book_id or ""))


def _progress_storage_key(book_id: str, directory: Optional[str] = None,
                          index: Optional[dict] = None, entry: Optional[dict] = None) -> str:
    safe_id = os.path.basename(book_id or "")
    if not directory:
        return safe_id
    if index is None:
        index = load_book_index(directory, safe_id) or {}
    token = index.get("progress_id")
    if not isinstance(token, str) or not re.fullmatch("[0-9a-f]{32}", token):
        token = ""
    # 恢复重名书时目录会变。仅使用本次恢复所登记的原名，不根据后缀猜测原名。
    if entry is None and re.search(r"_restored(?:_\d+)?_data$", safe_id):
        target = _book_seen_key(safe_id, directory)
        entry = next((row for row in _books_index_for_listing()
                      if _book_seen_key(row["id"], row["directory"]) == target), None)
    origin = (entry or {}).get("progress_origin")
    if (isinstance(origin, dict) and origin.get("progress_id") == token
            and _valid_folder_name(origin.get("id"))):
        safe_id = origin["id"]
    return _normp(directory) + "|" + safe_id + ("|" + token if token else "")


def _progress_index(value: object) -> int:
    index = int(str(value))
    if index < 0:
        raise ValueError("进度不能为负数")
    return index


def _resolve_progress_chapter(book: Book, index: int, href: Optional[str]) -> Optional[int]:
    """换版后只接受仍匹配的章节或唯一可定位的文件，旧进度仅检查范围。"""
    if 0 <= index < len(book.spine) and (not href or book.spine[index].href == href):
        return index
    if href:
        matches = [i for i, chapter in enumerate(book.spine) if chapter.href == href]
        if len(matches) == 1:
            return matches[0]
    return None


def _read_progress_record(progress: object, book: Optional[Book] = None) -> Optional[Dict[str, int]]:
    if not isinstance(progress, dict):
        return None
    try:
        chapter = _progress_index(progress["chapter_index"])
        paragraph = _progress_index(progress.get("paragraph_index", 0))
    except (KeyError, ValueError):
        return None
    if book is not None:
        chapter = _resolve_progress_chapter(book, chapter, progress.get("chapter_href"))
        if chapter is None:
            return None
    return {"chapter_index": chapter, "paragraph_index": paragraph}


def _stored_progress(book_id: str, directory: Optional[str], key: str, *, directories=None) -> Optional[dict]:
    store = CONFIG.get("reading_progress", {})
    if key in store:
        return store[key]
    if directory and key != _normp(directory) + "|" + book_id:
        return None
    safe_id = os.path.basename(book_id)
    legacy = store.get(safe_id, store.get(book_id))
    if directory and legacy:
        # 旧记录没有目录，书库有同名副本时无法判定归属。
        if directories is None:
            directories = get_book_directories()
        if any(_normp(base) != _normp(directory) and (Path(base) / safe_id / "book.json").is_file()
               for base in directories):
            return None
    return legacy


def _progress_directories(book_id: str, directory: Optional[str]) -> List[str]:
    """指定目录时按原目录定位。旧客户端没有传目录时不替它在多个副本中做选择。"""
    if not _valid_folder_name(book_id):
        raise HTTPException(400, detail="书籍 ID 无效")
    if directory is not None and directory != "":
        cleaned = _directory_path(directory)
        if not cleaned:
            raise HTTPException(400, detail="书籍目录无效")
        return [cleaned]
    return [base for base in get_book_directories() if (Path(base) / book_id / "book.json").is_file()]


def get_reading_progress(book_id: str, directory: Optional[str] = None,
                         progress_key: Optional[str] = None) -> Optional[Dict[str, int]]:
    matches = _progress_directories(book_id, directory)
    if len(matches) > 1:
        return None
    directory = matches[0] if matches else None
    if directory:
        book_id = _disk_book_id(book_id, directory)
    key = _progress_storage_key(book_id, directory)
    if progress_key is not None and progress_key != key:
        return None
    record = _stored_progress(book_id, directory, key)
    if not isinstance(record, dict) or not record:
        return None
    book = load_book_cached(book_id, directory, fallback=False)
    if book is None and record.get("chapter_href"):
        return None
    return _read_progress_record(record, book)


def set_reading_progress(book_id: str, chapter_index: int, paragraph_index: int,
                         directory: Optional[str] = None, chapter_href: Optional[str] = None,
                         *, storage_key: Optional[str] = None) -> None:
    if not book_id:
        return
    key = storage_key or _progress_storage_key(book_id, directory)
    with _config_lock:
        now = time.time()
        record = {
            "chapter_index": int(chapter_index),
            "paragraph_index": int(paragraph_index),
            "updated_at": now,
        }
        if chapter_href:
            record["chapter_href"] = chapter_href
        CONFIG.setdefault("reading_progress", {})[key] = record
        _pending_progress[key] = record
        interval = READING_PROGRESS_SAVE_INTERVAL
        if interval <= 0 or _last_reading_progress_save <= 0 or now - _last_reading_progress_save >= interval:
            flush_reading_progress()
            return
        _schedule_progress_flush()

def _normp(p: str) -> str:
    return shared_norm_path(p)

def add_to_books_index(book_id: str, directory: str, title: str = "", *, extra_fields: Optional[dict] = None):
    with _library_lock:
        shared_add_book_to_index(
            BOOKS_INDEX_FILE,
            book_id,
            directory,
            title,
            dedupe_by_directory=True,
            prepend=True,
            extra_fields=extra_fields,
        )

SUPPORTED_EXTS = [".epub", ".mobi", ".azw3", ".fb2", ".txt", ".pdf"]
IMPORT_MAX_WORKERS = 3
EXECUTOR: Optional[concurrent.futures.ProcessPoolExecutor] = None
IMPORT_JOBS: Dict[str, Dict[str, Any]] = {}
_jobs_lock = threading.RLock()


def _file_revision(path) -> str:
    """向页面传递可比对的版本，核实操作对象仍是页面上看到的文件。"""
    try:
        version = file_version(path)
    except OSError:
        return "missing"
    return hashlib.blake2b(repr(version).encode("ascii"), digest_size=16).hexdigest()


def _shelf_revision() -> int:
    """轮询只比较版本是否相同。索引由 CLI 或其他服务进程原子替换时也能发现。"""
    # 仅扫描得到的书可能从未登记。移入备份区时只有回收站索引会变化。
    # 进度也保存在配置中，只比较目录，避免每次保存进度都重新加载书架。
    directories = _configured_book_directories(_current_config())
    state = json.dumps([_file_revision(BOOKS_INDEX_FILE), _file_revision(TRASH_INDEX), directories]).encode("utf-8")
    # 保持浏览器可精确表示的整数，避免轮询中反复误判为变更。
    return int.from_bytes(hashlib.blake2b(state, digest_size=6).digest(), "big")


def _submit_import(path: str, base_dir: str, sanitize: bool):
    global EXECUTOR
    if EXECUTOR is None:
        EXECUTOR = concurrent.futures.ProcessPoolExecutor(max_workers=IMPORT_MAX_WORKERS)
    try:
        return EXECUTOR.submit(_job_worker, path, base_dir, sanitize)
    except BrokenProcessPool:
        # submit 已拒绝新任务，旧任务的结果仍由各自的回调处理，避免重复发布。
        EXECUTOR.shutdown(wait=False)
        EXECUTOR = concurrent.futures.ProcessPoolExecutor(max_workers=IMPORT_MAX_WORKERS)
        return EXECUTOR.submit(_job_worker, path, base_dir, sanitize)

def _find_ebook_convert() -> Optional[str]:
    cands = [
        which("ebook-convert"),
        r"C:\Program Files\Calibre2\ebook-convert.exe",
        r"C:\Program Files\Calibre\ebook-convert.exe",
    ]
    for p in cands:
        if p and os.path.exists(p):
            return p
    return None

def _sanitize_dir_name(name: str) -> str:
    try:
        # 保留中文、英文、数字，移除其他符号
        return re.sub(r"[^0-9A-Za-z\u4e00-\u9fa5]+", "", name)
    except Exception:
        return name


def _process_epub_to_out_dir(epub_path: str, out_dir: str) -> Dict[str, Any]:
    # 单本接口与 CLI 共用来源核对和发布规则，避免一个入口覆盖另一个入口的同名原件。
    folder = Path(out_dir)
    with file_lock(folder.parent / ".reader3-import"):
        try:
            book_obj = process_epub(epub_path, out_dir, cli_source=epub_path)
        except OutputConflictError as exc:
            raise HTTPException(409, detail=str(exc)) from exc
        publication = file_version(folder / "book.json")
    return {
        "book": book_obj,
        "out_dir": out_dir,
        "book_id": os.path.basename(out_dir),
        "base_dir": os.path.dirname(out_dir),
        "title": book_obj.metadata.title,
        "_publication": publication,
    }


def _import_source_names(input_path: str) -> set:
    """兼容旧版上传时清洗的名称，以及由 Calibre 生成的文件名。"""
    base = os.path.basename(input_path or "")
    root, ext = os.path.splitext(base)
    if base.lower().endswith(".converted.epub"):
        root, ext = base[:-len(".converted.epub")], ".converted.epub"
    stems = {root, _sanitize_dir_name(root)}
    names = {stem + ext for stem in stems if stem}
    if ext.lower() == ".converted.epub":
        # CLI 可能使用 sample.converted.epub 或 sample.txt.converted.epub。
        # 这些只是候选来源，原件与转换件必须再核对正文和图片。
        names.update(root + suffix for suffix in SUPPORTED_EXTS if suffix != ".epub")
        if Path(root).suffix.lower() in SUPPORTED_EXTS:
            names.add(root)
    elif ext.lower() != ".epub":
        names.update(stem + ".converted.epub" for stem in stems if stem)
        names.update(fit_import_stem(stem) + ".converted.epub" for stem in (root, base) if stem)
    return {name.lower() for name in names if name}


def _read_book_source_file(book_dir: str) -> str:
    index_path = os.path.join(book_dir, "index.json")
    try:
        with open(index_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        src = data.get("source_file") or ""
        if src:
            return os.path.basename(src)
    except Exception:
        pass
    book_path = os.path.join(book_dir, "book.json")
    try:
        with open(book_path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 16384))
            tail = f.read().decode("utf-8", errors="ignore")
        match = re.search(r'"source_file"\s*:\s*"((?:\\.|[^"\\])*)"', tail)
        if match:
            return os.path.basename(json.loads('"' + match.group(1) + '"'))
    except Exception:
        pass
    return ""


def _matching_source_index(book_dir: Path, names: set, converted_name: str = "") -> Optional[dict]:
    index = load_book_index(str(book_dir.parent), book_dir.name)
    if not index:
        return None
    recorded = index.get("source_file") or _read_book_source_file(str(book_dir))
    if not isinstance(recorded, str) or not recorded:
        return None
    recorded = os.path.basename(recorded)
    # 长转换文件名只保留一段原名与摘要，需要从已登记原件正向生成名称。
    if (recorded.lower() in names or (converted_name and not recorded.lower().endswith(".epub")
                                      and converted_name in _import_source_names(recorded))):
        index["source_file"] = recorded
        return index
    return None


def _can_reuse_import(folder: Path, index: dict, digest: str) -> bool:
    # 源文件摘要无法证明转换产物仍可用。仅对摘要、解析版本都匹配的候选项读取正文。
    if index.get("source_sha256") != digest or index.get("parser_revision") != PARSER_REVISION:
        return False
    try:
        with (folder / "book.json").open(encoding="utf-8") as src:
            previous = Book.from_dict(json.load(src))
        if (not previous.spine or len(previous.spine) != index["chapters"]
                or previous.metadata.title != index["title"]):
            return False
        # 图片章节的纯文本可以为空。HTML 空白或图片零字节时，重新解析原件再判断。
        if any(not ch.content or ch.content.isspace() for ch in previous.spine):
            return False
        for path in set(previous.images.values()):
            image = (folder / path).stat()
            if not S_ISREG(image.st_mode) or not image.st_size:
                return False
        return True
    except (OSError, ValueError, KeyError, AttributeError, TypeError):
        return False


def _same_imported_book(folder: Path, staging: Path, book: Book, source: Path) -> bool:
    """来源或解析版本无法直接对照时，以实际解析结果核对旧书。"""
    try:
        with (folder / "book.json").open(encoding="utf-8") as f:
            previous = Book.from_dict(json.load(f))
        index = read_book_index(folder / "index.json")
        if len(previous.spine) != index["chapters"] or previous.metadata.title != index["title"]:
            return False
        if (previous.spine != book.spine or previous.toc != book.toc
                or previous.images != book.images or previous.cover_image != book.cover_image):
            return False
        # 先导入原件或先导入转换件，均按原件格式处理 Calibre 随机生成的 UUID 和封面。
        extension = source.suffix.lower()
        previous_source = index.get("source_file") or previous.source_file
        if source.name.lower().endswith(".converted.epub") and isinstance(previous_source, str):
            original_ext = Path(previous_source).suffix.lower()
            if original_ext in SUPPORTED_EXTS:
                extension = original_ext
        if extension != ".epub" and previous.metadata.identifiers != book.metadata.identifiers:
            old_ids = previous.metadata.identifiers
            new_ids = book.metadata.identifiers
            if len(old_ids) != 1 or len(new_ids) != 1:
                return False
            if uuid.UUID(old_ids[0]).version != 4 or uuid.UUID(new_ids[0]).version != 4:
                return False
            previous.metadata.identifiers = new_ids
        if previous.metadata != book.metadata:
            return False
        for image in (staging / "images").iterdir():
            old_image = folder / "images" / image.name
            if extension == ".txt" and image.name == "cover_image.jpg":
                cover = old_image.stat()
                if S_ISREG(cover.st_mode) and cover.st_size and image.stat().st_size:
                    continue
            if not filecmp.cmp(image, old_image, shallow=False):
                return False
        return True
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        return False


def _job_worker(input_path: str, base_dir: str, sanitize: bool = False) -> Dict[str, Any]:
    source = Path(input_path)
    library = Path(base_dir)
    names = _import_source_names(input_path)
    converted_name = source.name.lower() if source.name.lower().endswith(".converted.epub") else ""
    file_stem = fit_import_stem((_sanitize_dir_name(source.stem) if sanitize else source.stem) or "book")

    def result(status: str, folder: Path, title: str, publication: tuple) -> dict:
        return {"status": status, "file": input_path, "out_dir": str(folder),
                "book_id": folder.name, "base_dir": base_dir, "title": title, "_publication": publication}

    def verify_input():
        if file_version(source) != original:
            raise ValueError("导入期间原文件发生变化，请待文件保存完成后重试")

    seen_versions = {}

    def candidates():
        # 解析期间其他进程也能发布书籍。复查时仅重读新增或变更过的候选索引。
        for folder in library.glob("*_data"):
            try:
                publication = file_version(folder / "book.json")
            except OSError:
                continue
            if seen_versions.get(folder) == publication:
                continue
            seen_versions[folder] = publication
            index = _matching_source_index(folder, names, converted_name)
            if not index:
                continue
            previous = index["source_file"].lower()
            recorded_digest = index.get("source_sha256")
            conversion_pair = (
                source.suffix.lower() != ".epub" and previous.endswith(".converted.epub")
                or converted_name and not previous.endswith(".epub")
            )
            if not recorded_digest or recorded_digest == digest or conversion_pair:
                yield folder, index, publication

    try:
        library.mkdir(parents=True, exist_ok=True)
        original = file_version(source)
        digest = source_digest(input_path)
        legacy_candidates = []
        for folder, index, publication in candidates():
            if _can_reuse_import(folder, index, digest):
                verify_input()
                return result("skipped", folder, index["title"], publication)
            legacy_candidates.append((folder, publication))

        with tempfile.TemporaryDirectory(dir=library, prefix=".reader3-import-") as work:
            epub_path = source
            if source.suffix.lower() != ".epub":
                converter = _find_ebook_convert()
                if not converter:
                    raise RuntimeError("缺少ebook-convert，无法转换")
                epub_path = Path(work) / (fit_import_stem(source.stem) + ".converted.epub")
                for attempt in range(2):
                    try:
                        # 重试仅使用本次转换生成的文件，避免上一次的半成品被误登记。
                        if attempt:
                            epub_path.unlink(missing_ok=True)
                        subprocess.run([converter, str(source), str(epub_path)], check=True)
                        if not epub_path.is_file() or not epub_path.stat().st_size:
                            raise OSError("转换后未生成有效的 EPUB 文件")
                        break
                    except (OSError, subprocess.CalledProcessError):
                        if attempt:
                            raise
                        time.sleep(1)
            staging = Path(work) / "book"
            for attempt in range(2):
                try:
                    book = process_epub(str(epub_path), str(staging),
                                        source_file=source.name, source_sha256=digest)
                    break
                except Exception:
                    if attempt:
                        raise
                    time.sleep(1)
            title = book.metadata.title or source.stem
            for folder, publication in legacy_candidates:
                if _same_imported_book(folder, staging, book, source):
                    verify_input()
                    return result("skipped", folder, title, publication)

            # 和 CLI 的目录替换共用同一把锁，避免在移走旧目录时抢占输出路径。
            with file_lock(library / ".reader3-import"):
                for folder, index, publication in candidates():
                    if (_can_reuse_import(folder, index, digest)
                            or _same_imported_book(folder, staging, book, source)):
                        verify_input()
                        return result("skipped", folder, title, publication)
                title_stem = fit_import_stem(_sanitize_dir_name(title) or file_stem)
                folder = library / (title_stem + "_data")
                suffix = 1
                while folder.exists():
                    next_stem = file_stem if suffix == 1 else f"{file_stem}_{suffix}"
                    folder = library / (next_stem + "_data")
                    suffix += 1
                verify_input()
                publication = file_version(staging / "book.json")
                staging.rename(folder)
                return result("done", folder, title, publication)
    except Exception as e:
        return {"status": "error", "error": str(e), "file": input_path}


def _register_published_book(book_id: str, base_dir: str, publication: Optional[tuple] = None) -> bool:
    """导入结束到登记之间书籍可能已被删除或替换，登记时以磁盘上的版本为准。"""
    library = Path(base_dir)
    # 和删除、恢复保持相同顺序：先锁书架，再锁书籍目录。解析和转换在锁外完成。
    with _library_lock, file_lock(BOOKS_INDEX_FILE), file_lock(library / ".reader3-import"):
        folder = library / book_id
        if not folder.exists():
            return False
        index = load_book_index(base_dir, book_id)
        if not index or not (folder / "book.json").is_file():
            raise ValueError(f"导入后书籍文件或索引不可用: {book_id}")
        if publication is not None and file_version(folder / "book.json") != publication:
            return False
        add_to_books_index(book_id, base_dir, index["title"])
        return True


def _make_import_callback(job_id: str):
    """创建导入任务完成后的回调函数，处理结果更新、索引登记和临时文件清理"""
    def _cb(f):
        with _jobs_lock:
            job = IMPORT_JOBS.get(job_id)
            if not job or job.get("future") is not f:
                return
        # 磁盘登记可能等待其他进程释放书架锁，不阻塞任务列表和其他提交。
        try:
            res = dict(f.result())
            if res.get("status") in ("done", "skipped"):
                registered = _register_published_book(res["book_id"], res["base_dir"], res.pop("_publication", None))
                if not registered:
                    if job.get("temp_input"):
                        raise ValueError("导入后书籍已被移动、替换或删除，请确认后重试")
                    res["status"] = "skipped"
                _cleanup_temp_input(job)
        except Exception as e:
            res = {"status": "error", "error": str(e) or type(e).__name__}
        with _jobs_lock:
            job.update(res)
            job.pop("future", None)
            job["finished_at"] = time.time()
        _compact_import_jobs()
    return _cb


def _schedule_import(path: str, base_dir: Optional[str] = None, sanitize: bool = False, temp_input: bool = False, display_name: Optional[str] = None) -> str:
    job_id = str(uuid.uuid4())
    p = os.path.abspath(path)
    bd = os.path.abspath(base_dir) if base_dir else os.path.dirname(p)
    job = {
        "id": job_id,
        "file": p,
        "display_name": display_name or os.path.basename(p),
        "status": "queued",
        "temp_input": bool(temp_input),
        "created_at": time.time(),
        "base_dir": bd,
        "sanitize": bool(sanitize),
    }
    with _jobs_lock:
        fut = _submit_import(p, bd, sanitize)
        job["future"] = fut
        IMPORT_JOBS[job_id] = job
    fut.add_done_callback(_make_import_callback(job_id))
    return job_id


def _cleanup_temp_input(job: dict) -> None:
    """成功或已存在时删除上传的临时原文件，失败时保留以便重试。"""
    if not job.get("temp_input"):
        return
    try:
        orig = job.get("file")
        if orig and os.path.isfile(orig):
            os.remove(orig)
            Path(orig).parent.rmdir()
    except OSError as exc:
        print(f"清理导入临时文件失败: {exc}")


def _retry_import_job(job_id: str) -> None:
    with _jobs_lock:
        job = IMPORT_JOBS.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="导入任务不存在")
        if job["status"] not in ("error", "skipped"):
            raise HTTPException(status_code=400, detail="仅错误或已跳过的任务可以重试")
        p = job.get("file")
        if not p or not os.path.isfile(p):
            raise HTTPException(status_code=410, detail="源文件已不存在，请重新上传")
        bd = job.get("base_dir") or _import_base_directory()
        # 仅在提交成功后切换状态。并发重试只能有一次从失败状态进入队列。
        fut = _submit_import(p, os.path.abspath(bd), bool(job.get("sanitize")))
        for field in ("error", "out_dir", "book_id", "title", "finished_at"):
            job.pop(field, None)
        job.update(status="queued", created_at=time.time(), future=fut)
    fut.add_done_callback(_make_import_callback(job_id))


def _compact_import_jobs() -> None:
    """保留最近结束的任务。仍在排队、转换或登记的任务不挤占可重试记录。"""
    with _jobs_lock:
        limit = IMPORT_JOBS_MAX
        if limit <= 0 or len(IMPORT_JOBS) <= limit:
            return
        ended = [jid for jid, job in IMPORT_JOBS.items() if job["status"] in ("done", "error", "skipped")]
        if len(ended) <= limit:
            return
        ended.sort(key=lambda jid: IMPORT_JOBS[jid].get("finished_at", 0))
        expired = [IMPORT_JOBS.pop(jid) for jid in ended[:-limit]]
    for job in expired:
        if job["status"] == "error":
            _cleanup_temp_input(job)


def _shutdown_imports() -> None:
    """等待已提交的转换和登记完成，再回收仅供本次服务重试的上传副本。"""
    global EXECUTOR
    with _jobs_lock:
        pool, EXECUTOR = EXECUTOR, None
        active = list(IMPORT_JOBS)
    if pool is not None:
        pool.shutdown(wait=True)
    with _jobs_lock:
        ended = [IMPORT_JOBS.pop(key) for key in active if key in IMPORT_JOBS]
    for job in ended:
        if job.get("status") == "error":
            _cleanup_temp_input(job)


def _directory_path(value: object) -> str:
    return clean_path(value) if isinstance(value, str) and "\0" not in value else ""


def _configured_book_directories(config: Optional[dict] = None, errors: Optional[list] = None) -> List[str]:
    """配置里的书籍目录。Windows 上大小写不同的同一路径只保留第一次。"""
    out = []
    seen = set()
    if config is None:
        config = CONFIG
    for raw in config.get("book_directories", ["."]):
        item = _directory_path(raw)
        if not item:
            if errors is not None:
                errors.append(f"无效书籍目录：{raw!r}")
            continue
        key = _normp(item)
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out


def _import_base_directory() -> str:
    config = _current_config()
    directories = _configured_book_directories(config)
    if not directories and config.get("book_directories"):
        raise HTTPException(400, detail="没有有效的导入目录，请检查书籍目录配置")
    base_dir = os.path.abspath(directories[0] if directories else ".")
    try:
        os.makedirs(base_dir, exist_ok=True)
    except OSError as exc:
        raise HTTPException(500, detail=f"导入目录不可用：{exc}") from exc
    return base_dir


def get_book_directories() -> List[str]:
    """获取所有书籍目录（包括从索引文件中提取的），进行路径规范化去重"""
    dirs = _configured_book_directories()
    seen = set(_normp(d) for d in dirs)
    for book in _books_index_for_listing():
        book_dir = book.get("directory", "")
        if book_dir:
            nd = _normp(book_dir)
            if nd not in seen:
                dirs.append(book_dir)
                seen.add(nd)
    return dirs


# === 书籍缓存（支持多目录） ===

# 以目录和书籍 ID 定位缓存，用打开的文件版本识别其他进程重新导入的书。
_book_cache: OrderedDict[str, tuple] = OrderedDict()


def _trim_book_cache() -> None:
    while len(_book_cache) > BOOK_CACHE_MAX:
        _book_cache.popitem(last=False)


def _resolve_preferred_dir(preferred_dir: Optional[str]) -> Optional[str]:
    if not preferred_dir:
        return None
    cleaned = clean_path(str(preferred_dir))
    if not cleaned:
        return None
    return os.path.abspath(cleaned)


def find_book_path(book_id: str, preferred_dir: Optional[str] = None, fallback: bool = True) -> Optional[str]:
    """在指定目录或所有配置目录中查找书籍"""
    safe_book_id = os.path.basename(book_id)
    preferred = _resolve_preferred_dir(preferred_dir)
    if preferred:
        json_path = os.path.join(preferred, safe_book_id, "book.json")
        if os.path.exists(json_path):
            return preferred
    if not fallback:
        return None

    for base_dir in get_book_directories():
        book_path = os.path.join(base_dir, safe_book_id)
        json_path = os.path.join(book_path, "book.json")
        if os.path.exists(json_path):
            return base_dir
    return None


def load_book_cached(book_id: str, preferred_dir: Optional[str] = None, fallback: bool = True) -> Optional[Book]:
    """从 JSON 文件加载书籍（支持多目录）"""
    safe_book_id = os.path.basename(book_id)
    base_dir = find_book_path(safe_book_id, preferred_dir, fallback=fallback)
    if not base_dir:
        return None

    key = _cache_key(safe_book_id, base_dir)
    json_path = os.path.join(base_dir, safe_book_id, "book.json")
    _trim_book_cache()
    try:
        with open(json_path, "r", encoding="utf-8") as f:
            stat = os.fstat(f.fileno())
            version = stat.st_ino, stat.st_mtime_ns, stat.st_size
            cached = _book_cache.get(key)
            if cached and cached[0] == version:
                _book_cache.move_to_end(key)
                return cached[1]
            data = json.load(f)
        book = Book.from_dict(data)
        if BOOK_CACHE_MAX > 0:
            _book_cache[key] = (version, book)
            _book_cache.move_to_end(key)
            _trim_book_cache()
        return book
    except Exception as e:
        print(f"加载书籍 {book_id} 时出错: {e}")
        return None


def get_book_base_dir(book_id: str, preferred_dir: Optional[str] = None, fallback: bool = True) -> Optional[str]:
    """获取书籍所在的基础目录"""
    return find_book_path(book_id, preferred_dir, fallback=fallback)


def _drop_book_cache(book_id: str, base_dir: Optional[str] = None) -> None:
    safe_id = os.path.normcase(os.path.basename(book_id or ""))
    if base_dir:
        _book_cache.pop(_cache_key(safe_id, base_dir), None)
    _book_cache.pop(safe_id, None)
    for key in list(_book_cache):
        if key == safe_id or key.endswith("|" + safe_id):
            if base_dir is None or key == _cache_key(safe_id, base_dir):
                _book_cache.pop(key, None)


def load_book_index(base_dir: str, folder_name: str) -> Optional[dict]:
    """加载轻量级索引用于书库列表"""
    try:
        return read_book_index(Path(base_dir) / folder_name / "index.json")
    except (OSError, ValueError):
        return None


IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".bmp", ".tif", ".tiff", ".ico", ".avif"}


def find_cover_image(base_dir: str, folder_name: str, *, read_book=None) -> Optional[str]:
    root = Path(base_dir) / folder_name
    files = set()
    # 老书可能把封面放在书籍根目录；纯文字书不必为查找封面读入所有正文。
    for directory in (root / "images", root):
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    if os.path.splitext(entry.name)[1].lower() in IMAGE_SUFFIXES and entry.is_file():
                        files.add(entry.name)
        except OSError:
            continue
    if len(files) <= 1:
        return next(iter(files), None)
    try:
        if read_book:
            data = read_book()
        else:
            with (root / "book.json").open(encoding="utf-8") as f:
                data = json.load(f)
        for ch in data.get("spine", [])[:5]:
            content = ch.get("content") or ""
            if "<img" not in content and "<image" not in content:
                continue
            for tag in BeautifulSoup(content, "html.parser").find_all(["img", "image"]):
                src = tag.get("src") or tag.get("xlink:href") or tag.get("href") or ""
                if re.match(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//)", src.strip()):
                    continue
                name = os.path.basename(unquote(src.split("#", 1)[0].split("?", 1)[0]))
                if name in files:
                    return name
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    names = sorted(files, key=str.casefold)
    return next((name for name in names if re.search(r"cover|封面|front", name, re.I)), names[0])


@dataclass(slots=True)
class _ShelfMetadata:
    # 每本书只保留书卡需要的索引字段、封面名和最近收听章节的摘要。
    index_version: tuple
    index: dict
    revision: str
    cover_version: Optional[tuple] = None
    cover: Optional[str] = None
    listening_version: Optional[tuple] = None
    chapters: int = 0
    chapter: Optional[int] = None
    detail: Optional[dict] = None


_SHELF_METADATA_LIMIT = 8192
_shelf_metadata = {}


def _build_book_info(book_id: str, base_dir: str, index: dict, entry: Optional[dict] = None,
                     *, metadata=None, directories=None) -> dict:
    """根据索引数据构建书库列表所需的书籍信息字典"""
    root = Path(base_dir) / book_id
    if metadata is None:
        metadata = _ShelfMetadata((), index, _file_revision(root / "book.json"))
    revision = metadata.revision
    # 老书可能同时需要解析封面和收听章节。只在本次构建期间持有全文。
    data = None

    def read_book():
        nonlocal data
        if data is None:
            with (root / "book.json").open(encoding="utf-8") as f:
                data = json.load(f)
        return data

    cover = index.get("cover_image")
    if not (isinstance(cover, str) and cover and os.path.basename(cover) == cover
            and (root / "images" / cover).is_file()):
        # 增删或重命名任意封面都会更新相应目录的版本。
        cover_version = revision, _file_revision(root), _file_revision(root / "images")
        if cover_version != metadata.cover_version:
            metadata.cover = find_cover_image(base_dir, book_id, read_book=read_book)
            metadata.cover_version = cover_version
        cover = metadata.cover
    progress_key = _progress_storage_key(book_id, base_dir, index, entry or {})
    record = _stored_progress(book_id, base_dir, progress_key, directories=directories)
    prog = _read_progress_record(record)
    chapters = index["chapters"]
    if prog:
        # 段落变化无需重新读取书籍，换版或换章时仍按文件名校验位置。
        version = revision, prog["chapter_index"], record.get("chapter_href")
        if version != metadata.listening_version:
            metadata.listening_version = None
            try:
                book = Book.from_dict(read_book())
                ci = _resolve_progress_chapter(book, prog["chapter_index"], record.get("chapter_href"))
                metadata.chapter = ci
                metadata.chapters = len(book.spine)
                metadata.detail = None if ci is None else {
                    "chapter_title": chapter_title_from_toc(book, ci),
                    "read_words": sum(len(ch.text) for ch in book.spine[:ci]),
                    "total_words": sum(len(ch.text) for ch in book.spine),
                    "current_chapter_words": len(book.spine[ci].text),
                }
                metadata.listening_version = version
            except (OSError, ValueError, TypeError, AttributeError, KeyError, RecursionError) as exc:
                print(f"加载书籍 {book_id} 时出错: {exc}")
        if metadata.listening_version is not None:
            chapters = metadata.chapters
        if metadata.listening_version is not None and metadata.chapter is not None:
            prog["chapter_index"] = metadata.chapter
        else:
            prog = None
    return {
        "id": book_id,
        "revision": revision,
        "_index_version": metadata.index_version,
        "title": index['title'],
        "author": ", ".join(index.get('authors', [])),
        "chapters": chapters,
        "location": base_dir,
        "progress_key": progress_key,
        "legacy_progress": progress_key == _normp(base_dir) + "|" + book_id,
        "cover": cover or "",
        "progress": prog or {},
        "progress_percent": round((prog["chapter_index"] + 1) / chapters * 100) if prog else None,
        "progress_detail": metadata.detail.copy() if prog else None,
    }


def scan_all_books(*, notebook_only=False) -> List[dict]:
    """扫描所有目录中的书籍"""
    global _shelf_metadata
    books = []
    seen_ids = set()
    entries = _books_index_for_listing()
    configured = _configured_book_directories()
    # 旧进度可能没有目录。一次扫描只读一次全局索引，保留同名书歧义检查。
    directories = {_normp(path): path for path in configured}
    directories.update({_normp(entry["directory"]): entry["directory"] for entry in entries})

    # 与索引去重的同时复用磁盘目录名，避免 Windows 逐本解析完整路径来校正大小写。
    discovered = {}
    for base_dir in configured:
        try:
            base_key = _normp(base_dir)
            for item in os.listdir(base_dir):
                name = os.path.normcase(item)
                if name.endswith("_data"):
                    discovered[base_key, name] = item, base_dir
        except OSError as exc:
            print(f"扫描目录 {base_dir} 时出错: {exc}")

    previous = _shelf_metadata if BOOK_CACHE_MAX else {}
    updated = {}

    def add(key, book_id, base_dir, entry=None):
        if key in seen_ids:
            return
        folder = Path(base_dir) / book_id
        try:
            cached = previous.get(key)
            book_path = folder / "book.json"
            revision = _file_revision(book_path)
            if revision == "missing":
                return
            if (not cached or cached.revision != revision) and not book_path.is_file():
                return
            path = folder / "index.json"
            version = file_version(path)
            if cached and cached.index_version == version:
                metadata = copy.copy(cached)
                metadata.revision = revision
            else:
                index = read_book_index(path)
                fields = ("title", "authors", "chapters", "cover_image", "progress_id")
                metadata = _ShelfMetadata(version, {k: index[k] for k in fields if k in index}, revision)
        except (OSError, ValueError):
            return
        if entry:
            book_id = discovered[key][0] if key in discovered else _disk_book_id(book_id, base_dir)
        if notebook_only:
            # 按书名筛选笔记时不需要封面或听书进度，避免为旧书加载全文。
            books.append({
                "id": book_id, "location": base_dir, "title": metadata.index["title"],
                "author": ", ".join(metadata.index.get("authors", [])),
                "progress_key": _progress_storage_key(book_id, base_dir, metadata.index, entry or {}),
            })
        else:
            books.append(_build_book_info(book_id, base_dir, metadata.index, entry,
                                          metadata=metadata, directories=directories.values()))
        seen_ids.add(key)
        if BOOK_CACHE_MAX and len(updated) < _SHELF_METADATA_LIMIT:
            updated[key] = metadata

    # 保持索引优先及各目录原有顺序。
    for entry in entries:
        key = _book_seen_key(entry["id"], entry["directory"])
        add(key, entry["id"], entry["directory"], entry)
    for key, (item, base_dir) in discovered.items():
        add(key, item, base_dir)

    # 整批替换，移出书架的条目不会残留，超大书架也不会逐项挤掉上次全部缓存。
    _shelf_metadata = updated
    return books


# === Favicon 路由（避免404错误） ===

@app.get("/favicon.ico")
async def favicon():
    """返回空的favicon，避免浏览器404错误"""
    # 如果存在 reader3.png，可以作为图标返回
    icon_path = Path(__file__).parent / "reader3.png"
    if icon_path.exists():
        return FileResponse(str(icon_path), media_type="image/png")
    # 否则返回空响应
    return Response(content=b"", media_type="image/x-icon")


# === 音频缓存 API（保存到工作目录） ===


AUDIO_CACHE_DIR = Path("tts_cache")
TTS_REF_UPLOAD_DIR = Path("tts_refs")
    
def get_audio_cache_path(cache_key: str) -> Path:
    """根据缓存键生成文件路径"""
    # 使用 MD5 哈希作为文件名，避免特殊字符问题
    hash_name = hashlib.md5(cache_key.encode('utf-8')).hexdigest()
    return AUDIO_CACHE_DIR / f"{hash_name}.wav"


def _audio_media_type(header: bytes, size: int) -> Optional[str]:
    # 历史缓存统一使用 .wav 文件名，实际格式由合成引擎决定。
    if header[:4] in (b"RIFF", b"RF64", b"RIFX") and header[8:12] == b"WAVE":
        # 对标准 PCM 头检查采样数据是否完整。流式头的长度可能尚未回填。
        if header[:4] == b"RIFF" and header[12:16] == b"fmt ":
            declared = int.from_bytes(header[4:8], "little")
            if declared != 0xffffffff and declared + 8 > size:
                return None
            if header[36:40] == b"data":
                samples = int.from_bytes(header[40:44], "little")
                if size <= 44 or (samples != 0xffffffff and samples > size - 44):
                    return None
        return "audio/wav"
    if header.startswith(b"ID3"):
        return "audio/mpeg"
    if header.startswith(b"fLaC"):
        return "audio/flac"
    if header.startswith(b"OggS"):
        return "audio/ogg"
    if len(header) >= 4 and header[0] == 0xff and header[1] & 0xe0 == 0xe0:
        return "audio/aac" if header[1] & 0xf6 == 0xf0 else "audio/mpeg"
    return None


@app.post("/api/tts/cache")
async def save_audio_cache(
    cache_key: str = Body(..., embed=True, description="缓存键（文本+引擎）"),
    audio_data: str = Body(..., embed=True, description="Base64编码的音频数据")
):
    """保存音频到本地缓存目录"""
    try:
        audio_bytes = base64.b64decode("".join(audio_data.split()), validate=True)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="音频数据格式错误") from exc
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="音频数据为空")
    if not _audio_media_type(audio_bytes[:44], len(audio_bytes)):
        raise HTTPException(status_code=400, detail="音频格式不受支持或数据不完整")
    cache_path = get_audio_cache_path(cache_key)
    try:
        if not await asyncio.to_thread(audio_cache_policy.save, cache_path, audio_bytes):
            return {"success": True, "cached": False, "size": 0}
        return {"success": True, "path": str(cache_path), "size": len(audio_bytes)}
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"保存缓存失败: {e}")

class _CachedAudioResponse(FileResponse):
    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            # 无效 Range 和客户端中断也必须释放本次读取的硬链接。
            Path(self.path).unlink(missing_ok=True)


@app.get("/api/tts/cache")
async def get_audio_cache(cache_key: str = Query(..., description="缓存键")):
    """从本地缓存获取音频"""
    return await asyncio.to_thread(_open_cached_audio, cache_key)


def _open_cached_audio(cache_key: str):
    cache_path = get_audio_cache_path(cache_key)
    # FileResponse 将在路由返回后重新打开文件。固定本次读取的版本，保留分段读取，
    # 避免同键被覆盖或清理时文件头与内容错配。快照不参与清理和统计。
    snapshot = AUDIO_CACHE_DIR / f".read-{uuid.uuid4().hex}"
    headers = {"Cache-Control": "no-store"}
    try:
        with audio_cache_policy.locked(AUDIO_CACHE_DIR):
            if not audio_cache_policy.readable(cache_path):
                return Response(status_code=204, headers=headers)
            snapshot.hardlink_to(cache_path)
    except FileNotFoundError:
        return Response(status_code=204, headers=headers)
    except OSError:
        # 只读目录和不支持硬链接的文件系统仍可整段读取。
        try:
            if not audio_cache_policy.readable(cache_path):
                return Response(status_code=204, headers=headers)
            data = cache_path.read_bytes()
        except FileNotFoundError:
            return Response(status_code=204, headers=headers)
        media = _audio_media_type(data[:44], len(data))
        if not media:
            return Response(status_code=204, headers=headers)
        return Response(data, media_type=media, headers=headers)

    try:
        with snapshot.open("rb") as audio:
            stat = os.fstat(audio.fileno())
            media = _audio_media_type(audio.read(44), stat.st_size)
        if media:
            return _CachedAudioResponse(snapshot, media_type=media, stat_result=stat, headers=headers)
    except OSError:
        snapshot.unlink(missing_ok=True)
        raise
    snapshot.unlink(missing_ok=True)
    return Response(status_code=204, headers=headers)


@app.delete("/api/tts/cache")
async def clear_audio_cache():
    """清空所有音频缓存"""
    try:
        await asyncio.to_thread(audio_cache_policy.clear, AUDIO_CACHE_DIR)
        return {"success": True, "message": "缓存已清空"}
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"清空缓存失败: {e}")

@app.get("/api/tts/cache/stats")
async def get_cache_stats():
    """统计缓存文件的实际磁盘占用，包括仍待清理的损坏文件。"""
    try:
        return await asyncio.to_thread(audio_cache_policy.stats, AUDIO_CACHE_DIR)
    except OSError as exc:
        raise HTTPException(503, "无法读取音频缓存，请检查目录权限") from exc


@app.post("/api/tts/cache/preview")
def preview_audio_cache(data: audio_cache_policy.Preview):
    try:
        return audio_cache_policy.preview(AUDIO_CACHE_DIR, data)[0]
    except OSError as exc:
        raise HTTPException(503, "无法预览音频缓存，请检查目录权限") from exc


@app.post("/api/tts/cache/apply")
def apply_audio_cache(data: audio_cache_policy.Apply):
    try:
        return audio_cache_policy.apply(AUDIO_CACHE_DIR, data)
    except OSError as exc:
        raise HTTPException(503, "无法保存缓存容量设置，请检查目录权限") from exc


@app.get("/.well-known/appspecific/com.chrome.devtools.json")
async def chrome_devtools_manifest():
    return Response(content="{}", media_type="application/json")


# === API 路由 ===

async def render_library(request: Request, context: dict):
    # 只处理书架 HTML，配对码和流式音频均不经过此处。
    response = templates.TemplateResponse(request, "library.html", context,
                                          headers={"Cache-Control": "no-store", "Vary": "Accept-Encoding"})
    if len(response.body) >= 16 * 1024:
        encodings = request.headers.get("accept-encoding", "").lower().split(",")
        for encoding in encodings:
            name, _, weight = encoding.strip().partition(";")
            if name.strip() != "gzip":
                continue
            if not weight or re.fullmatch(r"\s*q\s*=\s*(?:1(?:\.0*)?|0?\.\d*[1-9]\d*)\s*", weight):
                body = await asyncio.to_thread(gzip.compress, response.body, compresslevel=3, mtime=0)
                response.body = body
                response.headers["Content-Encoding"] = "gzip"
                response.headers["Content-Length"] = str(len(body))
            break
    return response


@app.get("/", response_class=HTMLResponse)
async def library_view(request: Request):
    """列出所有已处理的书籍"""
    revision = _shelf_revision()
    books = scan_all_books()
    app.state.position_shelf = revision, books
    return await render_library(request, {
        "books": books,
        "library_revision": revision,
        # 目录标签仅显示配置中的目录
        "directories_config": _configured_book_directories()
    })


def list_reading_positions(device_id, books, *, lan=False):
    # 只匹配当前书架，移动端不返回电脑路径、设备 ID 或原章节文件名。
    records = dict(reading_positions.latest(READING_POSITIONS_FILE, device_id))
    result = []
    for item in books:
        public = reading_positions.book_key(item["progress_key"])
        record = records.get(public)
        if not record:
            continue
        # 书架版本不包含单书文件。只复核有接读记录的书，避免轮询时重扫整个书架。
        folder = Path(item["location"]) / item["id"]
        index_path = folder / "index.json"
        try:
            if file_version(index_path) != item["_index_version"]:
                index = read_book_index(index_path)
                if _progress_storage_key(item["id"], item["location"], index) != item["progress_key"]:
                    continue
        except (OSError, ValueError):
            continue
        revision = _file_revision(folder / "book.json")
        if revision == "missing":
            continue
        chapter = record.chapter_index
        if record.revision != revision:
            book = load_book_cached(item["id"], item["location"], fallback=False)
            chapter = book and _resolve_progress_chapter(book, chapter, record.chapter_href)
            if chapter is None:
                continue
        result.append({
            "progress_key": public if lan else item["progress_key"],
            "device_type": record.device_type, "record_id": record.record_id,
            "chapter_index": chapter, "paragraph_index": record.paragraph_index,
            "updated_at": record.updated_at,
        })
    return {"positions": result}


def store_reading_position(data, book, directory, storage_key):
    chapter = _resolve_progress_chapter(book, data.chapter_index, data.chapter_href)
    if chapter is None or book.spine[chapter].href != data.chapter_href:
        raise HTTPException(409, "书籍章节已变更")
    revision = _file_revision(Path(directory) / data.book_id / "book.json")
    if revision == "missing":
        raise HTTPException(409, "书籍已不可用")
    reading_positions.save(READING_POSITIONS_FILE, storage_key, data, chapter, revision)
    return {"success": True}


@app.get("/api/reading-position")
async def reading_position_list(device_id: reading_positions.DeviceID, response: Response):
    response.headers["Cache-Control"] = "no-store"
    revision = _shelf_revision()
    cached = getattr(app.state, "position_shelf", None)
    if cached is None or cached[0] != revision:
        cached = revision, scan_all_books()
        app.state.position_shelf = cached
    return list_reading_positions(device_id, cached[1])


def _resolve_reader_book(data):
    directory = _progress_directories(data.book_id, data.directory)[0]
    book_id = _disk_book_id(data.book_id, directory)
    storage_key = _progress_storage_key(book_id, directory)
    book = load_book_cached(book_id, directory, fallback=False) if storage_key == data.progress_key else None
    if not book:
        raise HTTPException(409, "书籍已变更")
    return storage_key, book, directory


def notebook_shelf():
    # 笔记本可在手机已打开的页面中独立刷新，扫描前也要同步电脑上的目录配置。
    _current_config()
    return scan_all_books(notebook_only=True)


reading_tools.install(app, _resolve_reader_book, notebook_shelf)
annotation_backup.install(app)


@app.post("/api/reading-position")
async def update_reading_position(data: reading_positions.Update):
    storage_key, book, directory = _resolve_reader_book(data)
    return store_reading_position(data, book, directory, storage_key)


@app.get("/read/{book_id}/images/{image_name}")
async def serve_image(book_id: str, image_name: str, book_dir: Optional[str] = Query(None, alias="dir")):
    """为书籍提供图片服务"""
    safe_book_id = os.path.basename(book_id)
    safe_image_name = os.path.basename(image_name)
    
    base_dir = get_book_base_dir(book_id, book_dir, fallback=not bool(book_dir))
    if not base_dir:
        raise HTTPException(status_code=404, detail="书籍未找到")
    
    images_dir = os.path.abspath(os.path.join(base_dir, safe_book_id, "images"))
    root_dir = os.path.abspath(os.path.join(base_dir, safe_book_id))
    candidates = [
        os.path.abspath(os.path.join(images_dir, safe_image_name)),
        os.path.abspath(os.path.join(root_dir, safe_image_name)),
    ]

    suffix = os.path.splitext(safe_image_name)[1].lower()
    for img_path in candidates:
        in_images = img_path.startswith(images_dir + os.sep)
        in_root = img_path.startswith(root_dir + os.sep)
        if not in_images and not (in_root and suffix in IMAGE_SUFFIXES):
            continue
        if os.path.isfile(img_path):
            return FileResponse(img_path)
    raise HTTPException(status_code=404, detail="图片未找到")


LOCAL_IMAGE_SUFFIXES = IMAGE_SUFFIXES - {".svg"}


@app.get("/api/local-image")
async def local_image(path: str = Query(..., description="本机图片路径")):
    """给阅读页背景使用。只返回图片文件。"""
    raw = clean_path(path)
    if not raw:
        raise HTTPException(status_code=400, detail="路径不能为空")
    abs_path = os.path.abspath(raw)
    suffix = os.path.splitext(abs_path)[1].lower()
    if suffix not in LOCAL_IMAGE_SUFFIXES:
        raise HTTPException(status_code=400, detail="只支持图片文件")
    if not os.path.isfile(abs_path):
        raise HTTPException(status_code=404, detail="图片不存在")
    media_type = mimetypes.guess_type(abs_path)[0] or "application/octet-stream"
    return FileResponse(abs_path, media_type=media_type)


@app.get("/read/{book_id}")
async def redirect_to_first_chapter(book_id: str, request: Request):
    """默认从头阅读。书库恢复滚动位置时先核对换版后的实际章节。"""
    chapter = 0
    # ASGI 的 path 已解码，直接拆 request.url 会把书名内的 # 或 ? 当作 URL 分隔符。
    params = request.query_params
    query = urlencode([(k, v) for k, v in params.multi_items() if k not in ("resume_chapter", "resume_href")])
    if "resume_chapter" in params:
        try:
            saved = _progress_index(params["resume_chapter"])
        except ValueError:
            saved = None
        if saved is not None:
            directory = params.get("dir")
            book = load_book_cached(book_id, directory, fallback=not directory)
            if book:
                chapter = _resolve_progress_chapter(book, saved, params.get("resume_href")) or 0
    url = f"/read/{quote(book_id, safe='')}/{chapter}"
    if query:
        url += "?" + query
    return RedirectResponse(url=url, status_code=302)


def _rewrite_chapter_images(book_id, images, chapter_href, html, dir_q):
    """只重写实际的图片属性，避免把正文、data-src 或内嵌图片当作本地路径。"""
    if not re.search(r"<(?:img|image|source)\b|\burl\s*\(", html, re.I):
        return html
    images = images or {}
    local = set(images.values())
    prefix = f"/read/{quote(book_id, safe='')}/images/"

    def image_url(value: str, *, converted: bool = False) -> str:
        src = value.strip()
        if not src or re.match(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//|#|\?)", src):
            return value
        path, _, fragment = src.partition("#")
        path = path.split("?", 1)[0]
        # 导入时 img 和 SVG 的地址已转换；srcset 和 CSS 仍相对于原章节。
        if converted and path in local:
            mapped = path
        elif path.startswith("/read/"):
            mapped = unquote(path)
        else:
            mapped = _lookup_image(images, chapter_href, path) or unquote(path)
        name = os.path.basename(mapped)
        if not name:
            return value
        suffix = "#" + quote(fragment, safe="%") if fragment else ""
        return prefix + quote(name, safe="") + dir_q + suffix

    def srcset(value: str) -> str:
        # 候选 URL 可以含逗号（例如 data:image/png;base64,...），描述符以逗号分隔。
        candidates = []
        while parts := value.lstrip(" ,\t\r\n\f").split(None, 1):
            url = parts[0]
            value = parts[1] if len(parts) > 1 else ""
            descriptor = ""
            if not url.endswith(","):
                descriptor, _, value = value.partition(",")
            candidates.append((image_url(url.rstrip(",")) + " " + descriptor).strip())
        return ", ".join(candidates)

    def css_url(match):
        src = match.group(2)
        rewritten = image_url(src)
        return match.group(0) if rewritten == src else f"url('{rewritten}')"

    soup = BeautifulSoup(html, "html.parser")
    attributes = {"img": ("src",), "image": ("href", "xlink:href"), "source": ()}
    for tag in soup.find_all(list(attributes)):
        for attr in attributes[tag.name]:
            if tag.get(attr):
                tag[attr] = image_url(tag[attr], converted=True)
        if tag.get("srcset"):
            tag["srcset"] = srcset(tag["srcset"])
    for tag in soup.find_all(style=True):
        tag["style"] = re.sub(r"""url\(\s*(["']?)([^"')]+?)\1\s*\)""", css_url, tag["style"], flags=re.I)
    return soup.decode_contents()


@app.get("/read/{book_id}/{chapter_index}", response_class=HTMLResponse)
async def read_chapter(
    request: Request,
    book_id: str,
    chapter_index: int,
    book_dir: Optional[str] = Query(None, alias="dir"),
):
    """阅读器主界面"""
    tts_config = _current_config().get("tts", {})
    tts_config = {**tts_config, "saved_refs": _saved_refs(tts_config)}
    resolved_dir = get_book_base_dir(book_id, book_dir, fallback=not bool(book_dir)) or ""
    book_id = _disk_book_id(book_id, resolved_dir)
    book = load_book_cached(book_id, resolved_dir, fallback=False)
    if not book:
        raise HTTPException(status_code=404, detail="书籍未找到")
    return render_chapter(request, book, book_id, chapter_index, resolved_dir,
                          _progress_storage_key(book_id, resolved_dir), tts_config)


def render_chapter(request: Request, book: Book, book_id: str, chapter_index: int,
                   public_dir: str, progress_key: str, tts_config: dict, *, lan: bool = False,
                   storage_key: Optional[str] = None):
    """两种入口共用排版。局域网只传目录代号和可公开的朗读选项。"""
    dir_q = ("?dir=" + quote(public_dir, safe="")) if public_dir else ""
    params = request.query_params
    fragment = params.get("fragment") == "1"
    handoff = None
    if "handoff" in params and not fragment:
        record = reading_positions.lookup(READING_POSITIONS_FILE, storage_key or progress_key, params["handoff"])
        if record:
            actual = _resolve_progress_chapter(book, record.chapter_index, record.chapter_href)
            if actual is not None:
                if actual != chapter_index:
                    target = f"/read/{quote(book_id, safe='')}/{actual}{dir_q}"
                    return RedirectResponse(target + ("&" if dir_q else "?") + "handoff=" + record.record_id,
                                            status_code=302, headers={"Cache-Control": "no-store"})
                handoff = {**record.public(), "chapter_index": actual}

    if chapter_index < 0 or chapter_index >= len(book.spine):
        raise HTTPException(status_code=404, detail="章节未找到")

    current_chapter = book.spine[chapter_index]
    prev_idx = chapter_index - 1 if chapter_index > 0 else None
    next_idx = chapter_index + 1 if chapter_index < len(book.spine) - 1 else None

    content_html = _rewrite_chapter_images(book_id, book.images, current_chapter.href, current_chapter.content, dir_q)
    if fragment:
        return HTMLResponse('<div id="book-content">' + content_html + '</div>', headers={
            "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; sandbox",
        })

    return templates.TemplateResponse(request, "reader.html", {
        "handoff": handoff,
        "reading_tools": True,
        "book": book,
        "current_chapter": current_chapter,
        "chapter_index": chapter_index,
        "book_id": book_id,
        "book_dir": public_dir,
        "progress_key": progress_key,
        "lan": lan,
        "dir_q": dir_q,
        "prev_idx": prev_idx,
        "next_idx": next_idx,
        "tts_config": tts_config,
        "content_html": content_html,
        "chapter_title": chapter_title_from_toc(book, chapter_index),
    }, headers={"Cache-Control": "no-store"})




# === 配置 API ===

@app.get("/api/config")
async def get_config():
    """获取当前配置"""
    return _current_config()


def _saved_refs(tts: dict) -> list:
    """兼容早期的纯路径记录，单条损坏记录不影响其余参考音频。"""
    refs = []
    for item in tts.get("saved_refs", []):
        if isinstance(item, str):
            item = {"path": item}
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            continue
        path = clean_path(item["path"])
        if path:
            prompt = item.get("prompt")
            refs.append({**item, "path": path, "prompt": prompt if isinstance(prompt, str) else ""})
    return refs


def _remember_ref(path: str, prompt: str) -> list:
    path = clean_path(path)
    if not path:
        raise HTTPException(400, detail="参考音频路径不能为空")
    with _edit_config() as config:
        refs = _saved_refs(config["tts"])
        remaining = [ref for ref in refs if (ref["path"], ref["prompt"]) != (path, prompt)]
        config["tts"]["saved_refs"] = [{"path": path, "prompt": prompt}, *remaining[:99]]
    return config["tts"]["saved_refs"]


REFERENCE_AUDIO_EXTS = {".mp3", ".wav", ".flac", ".ogg", ".m4a", ".aac"}


def _reference_name(file: UploadFile) -> Path:
    if not file or not file.filename:
        raise HTTPException(400, detail="文件无效")
    name = Path(file.filename.replace("\\", "/")).name
    if not name or (Path(name).suffix.lower() not in REFERENCE_AUDIO_EXTS
                    and not (file.content_type or "").lower().startswith("audio/")):
        raise HTTPException(400, detail="请选择音频文件")
    return Path(name)


@app.post("/api/tts/upload-ref")
async def upload_tts_ref(file: UploadFile = File(...)):
    name = _reference_name(file)
    pending = None
    try:
        TTS_REF_UPLOAD_DIR.mkdir(exist_ok=True)
        # 独占创建，失败回滚只能清理本次上传的文件。
        with tempfile.NamedTemporaryFile(dir=TTS_REF_UPLOAD_DIR, prefix="ref_",
                                         suffix=name.suffix or ".wav", delete=False) as out:
            pending = Path(out.name)
            while chunk := await file.read(1024 * 1024):
                out.write(chunk)
            if not out.tell():
                raise HTTPException(400, detail="上传的音频为空")
        path = str(pending.absolute())
        refs = _remember_ref(path, name.stem)
        pending = None
        return {"success": True, "path": path, "refs": refs}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"上传参考音频失败: {e}")
    finally:
        if pending is not None:
            pending.unlink(missing_ok=True)


async def _index_management(api_url: str, method: str, endpoint: str, *, timeout=10.0, **kwargs):
    """IndexTTS 管理接口只有成功且可解析的响应才可供页面使用。"""
    base = api_url.strip().rstrip("/")
    if not base:
        raise HTTPException(400, detail="IndexTTS2 API 地址未配置")
    try:
        response = await HTTP_CLIENT.request(method, f"{base}/{endpoint}", timeout=timeout, **kwargs)
    except httpx.TimeoutException as exc:
        raise HTTPException(504, detail="IndexTTS2 请求超时") from exc
    except httpx.RequestError as exc:
        raise HTTPException(503, detail=f"无法连接到 IndexTTS2：{exc}") from exc
    try:
        data = response.json()
    except ValueError:
        data = None
    if not response.is_success or (isinstance(data, dict) and data.get("success") is False):
        status = response.status_code if response.is_error else 502
        detail = (data.get("detail") or data.get("message")) if isinstance(data, dict) else None
        raise HTTPException(status, detail=detail or response.text[:500] or "IndexTTS2 请求失败")
    if not isinstance(data, list if method == "GET" else dict):
        raise HTTPException(502, detail="IndexTTS2 返回数据格式错误")
    return data


@app.post("/api/tts/upload-indextts-ref")
async def upload_indextts_ref(file: UploadFile = File(...), api_url: str = Query(..., description="IndexTTS2 API 地址")):
    name = _reference_name(file)
    if not await file.read(1):
        raise HTTPException(400, detail="上传的音频为空")
    await file.seek(0)
    data = await _index_management(api_url, "POST", "upload_audio", timeout=300.0, files={
        "audio_file": (name.name, file.file, file.content_type or "audio/wav"),
    })
    path = data.get("file_path")
    if not isinstance(path, str) or not path.strip():
        raise HTTPException(502, detail="IndexTTS2 返回数据缺少文件路径")
    try:
        refs = _remember_ref(path, name.stem)
    except (ValueError, OSError) as exc:
        # 文件已提交到独立服务，保留返回的路径，避免用户反复上传。
        return {"success": True, "path": path, "warning": f"已上传音频，但保存常用列表失败：{exc}"}
    return {"success": True, "path": path, "refs": refs}


# === 参考音频列表配置 ===
    
@app.get("/api/tts/refs")
async def get_saved_refs():
    """获取已保存的参考音频列表"""
    return {"refs": _saved_refs(_current_config()["tts"])}


@app.post("/api/tts/refs")
async def add_saved_ref(
    path: str = Body(..., embed=True, description="参考音频路径"),
    prompt: str = Body("", embed=True, description="参考文本")
):
    """添加参考音频到配置"""
    return {"success": True, "refs": _remember_ref(path, prompt)}


@app.delete("/api/tts/refs")
async def delete_saved_ref(
    path: str = Query(..., description="要删除的参考音频路径"),
    prompt: Optional[str] = Query(None, description="指定时仅删除对应文本，省略则删除该路径的全部记录"),
):
    """删除指定参考音频"""
    path_clean = clean_path(path)
    if not path_clean:
        raise HTTPException(400, detail="参考音频路径不能为空")
    with _edit_config() as config:
        refs = _saved_refs(config["tts"])
        config["tts"]["saved_refs"] = [
            r for r in refs if r["path"] != path_clean or (prompt is not None and r["prompt"] != prompt)
        ]
    return {"success": True, "refs": config["tts"]["saved_refs"]}


def _ref_directory_files(directory: str) -> list:
    if not directory:
        return []
    files = [path for path in Path(directory).iterdir()
             if path.suffix.lower() in REFERENCE_AUDIO_EXTS and path.is_file()]
    return [{"name": path.name, "path": str(path), "prompt": path.stem}
            for path in sorted(files, key=lambda p: p.name.casefold())]

@app.post("/api/tts/ref-dir")
async def save_ref_audio_dir(
    dir_path: str = Body(..., embed=True, description="参考音频目录路径")
):
    """保存参考音频目录到配置"""
    dir_clean = clean_path(dir_path)
    try:
        files = await asyncio.to_thread(_ref_directory_files, dir_clean)
    except (OSError, ValueError) as e:
        raise HTTPException(400, detail=f"阅读器无法读取参考音频目录：{e}") from e
    _save_config_changes({"tts": {"ref_audio_dir": dir_clean}})
    return {"success": True, "dir_path": dir_clean, "files": files}


@app.get("/api/tts/ref-dir")
async def get_ref_audio_dir():
    """获取已保存的参考音频目录"""
    dir_path = _current_config().get("tts", {}).get("ref_audio_dir", "")
    try:
        files = await asyncio.to_thread(_ref_directory_files, dir_path)
    except (OSError, ValueError, TypeError) as e:
        return {"dir_path": dir_path, "files": [], "warning": f"参考音频目录暂不可用：{e}"}
    return {"dir_path": dir_path, "files": files}


@app.post("/api/tts/preload")
async def set_preload_count(count: int = Body(..., embed=True, ge=-1, strict=True, description="预加载段数，-1表示不限制")):
    """设置预加载段数并保存配置"""
    _save_config_changes({"tts": {"preload_count": count}})
    return {"success": True, "preload_count": count}


@app.get("/api/config/advanced")
async def get_advanced_config():
    cfg = _current_config()
    cache_cfg = cfg.get("cache", {})
    return {
        "reading_progress_save_interval": cfg.get("reading_progress_save_interval", READING_PROGRESS_SAVE_INTERVAL),
        "import_jobs_max": cfg.get("import_jobs_max", IMPORT_JOBS_MAX),
        "cache_max_books": cache_cfg.get("max_books", BOOK_CACHE_MAX),
    }


@app.post("/api/config/advanced")
async def update_advanced_config(payload: Dict[str, Any]):
    changes = {}
    def limit(value):
        if isinstance(value, bool) or isinstance(value, float) and not value.is_integer():
            raise ValueError("缓存和任务数量必须是整数")
        return max(0, int(value))

    try:
        if "reading_progress_save_interval" in payload:
            if isinstance(payload["reading_progress_save_interval"], bool):
                raise ValueError("进度保存间隔必须是数字")
            v = float(payload["reading_progress_save_interval"])
            if not math.isfinite(v) or v > threading.TIMEOUT_MAX:
                raise ValueError("进度保存间隔超出范围")
            if v < 0:
                v = 0.0
            changes["reading_progress_save_interval"] = v
        if "import_jobs_max" in payload:
            changes["import_jobs_max"] = limit(payload["import_jobs_max"])
        if "cache_max_books" in payload:
            changes["cache"] = {"max_books": limit(payload["cache_max_books"])}
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"参数解析错误: {e}")
    if changes:
        _save_config_changes(changes)
        _trim_book_cache()
        _compact_import_jobs()
    return {
        "success": True,
        "config": {
            "reading_progress_save_interval": READING_PROGRESS_SAVE_INTERVAL,
            "import_jobs_max": IMPORT_JOBS_MAX,
            "cache_max_books": BOOK_CACHE_MAX,
        },
    }

# === 朗读进度存储 ===

@app.get("/api/progress")
async def get_progress(
    book_id: str = Query(..., description="书籍 ID"),
    directory: Optional[str] = Query(None, description="书籍所在目录"),
    progress_key: Optional[str] = None,
):
    """获取朗读进度"""
    _current_config()
    progress = get_reading_progress(book_id, directory, progress_key)
    return progress or {}


@app.post("/api/progress")
async def save_progress(request: Request):
    """保存朗读进度：兼容任意 JSON/表单格式，避免 422 校验错误"""
    data = {}
    try:
        # 优先解析 JSON
        data = await request.json()
    except Exception:
        # 回退解析表单
        try:
            form = await request.form()
            data = dict(form)
        except Exception:
            data = {}
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="进度参数格式错误")
    book_id = data.get("book_id")
    if not isinstance(book_id, str) or not book_id.strip():
        raise HTTPException(status_code=400, detail="book_id 不能为空")
    try:
        chapter_index = _progress_index(data["chapter_index"])
        paragraph_index = _progress_index(data.get("paragraph_index", 0))
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="章节和段落索引必须是非负整数") from exc
    href = data.get("chapter_href")
    if href is not None and not isinstance(href, str):
        raise HTTPException(status_code=400, detail="章节文件名格式错误")
    _current_config()
    matches = _progress_directories(book_id, data.get("directory"))
    if len(matches) > 1:
        raise HTTPException(409, detail="存在同名书籍，请指定书籍目录")
    directory = matches[0] if matches else None
    if directory:
        book_id = _disk_book_id(book_id, directory)
    key = _progress_storage_key(book_id, directory)
    if "progress_key" in data and data["progress_key"] != key:
        raise HTTPException(409, detail="书籍已变更，请重新打开书籍")
    book = load_book_cached(book_id, directory, fallback=False)
    if book:
        chapter_index = _resolve_progress_chapter(book, chapter_index, href)
        if chapter_index is None:
            raise HTTPException(status_code=409 if href else 400, detail="章节不存在，请重新打开书籍")
        href = book.spine[chapter_index].href
    elif href or (directory and (Path(directory) / book_id / "book.json").exists()):
        raise HTTPException(status_code=409, detail="书籍已不可用，请重新打开书籍")
    set_reading_progress(book_id, chapter_index, paragraph_index, directory, href, storage_key=key)
    return {"success": True}


async def _directory_payload(request: Request) -> tuple[str, dict]:
    try:
        data = await request.json()
    except ValueError as exc:
        raise HTTPException(400, detail="目录参数格式错误") from exc
    path = _directory_path(data.get("path")) if isinstance(data, dict) else ""
    if not path:
        raise HTTPException(400, detail="请提供有效的目录路径")
    return os.path.abspath(path), data


@app.post("/api/config/add-directory")
async def add_directory(request: Request):
    """添加书籍目录"""
    path, _ = await _directory_payload(request)
    norm_new = _normp(path)
    
    if not os.path.exists(path):
        raise HTTPException(status_code=400, detail="路径不存在")
    
    # 必须是目录，不能是文件
    if not os.path.isdir(path):
        raise HTTPException(status_code=400, detail="请输入目录路径，不是文件路径")
    
    try:
        with _edit_config() as config:
            if not any(_normp(item) == norm_new for item in _configured_book_directories(config)):
                config["book_directories"].append(path)
    except (OSError, ValueError) as exc:
        raise HTTPException(500, detail=f"添加目录失败：{exc}") from exc
    return {"success": True, "directories": _configured_book_directories(config)}


@app.post("/api/config/remove-directory")
async def remove_directory(request: Request):
    path, data = await _directory_payload(request)
    flag = str(data.get("keep_index", False)).strip().lower()
    if flag not in ("true", "false", "1", "0"):
        raise HTTPException(400, detail="keep_index 必须为布尔值")
    keep_index = flag in ("true", "1")
    target = _normp(path)

    def matches(raw):
        directory = _directory_path(raw)
        return bool(directory) and _normp(directory) == target

    try:
        # 先提交索引，失败则退出 _edit_config，不写入目录配置。保留索引模式无需打开索引文件。
        with _library_lock, (nullcontext() if keep_index else file_lock(BOOKS_INDEX_FILE)):
            index_written = False
            try:
                with _edit_config() as config:
                    config["book_directories"] = [d for d in config["book_directories"] if not matches(d)]
                    if not keep_index:
                        entries = load_books_index()
                        filtered = [e for e in entries if not matches(e.get("directory", "."))]
                        if len(filtered) != len(entries):
                            save_books_index(filtered)
                            index_written = True
            except (OSError, ValueError):
                if index_written:
                    _rollback_books_index(entries)
                raise
    except (OSError, ValueError) as exc:
        raise HTTPException(500, detail=f"移除目录失败：{exc}") from exc
    return {"success": True, "directories": _configured_book_directories(config)}

async def _import_payload(request: Request) -> dict:
    try:
        data = await request.json()
    except ValueError as exc:
        raise HTTPException(400, detail="导入参数不是有效的 JSON") from exc
    if not isinstance(data, dict) or not isinstance(data.get("path"), str):
        raise HTTPException(400, detail="请提供文件或目录路径")
    return data


@app.post("/api/import/book")
async def import_book(request: Request):
    data = await _import_payload(request)
    path = clean_path(data.get("path", ""))
    if not path:
        raise HTTPException(status_code=400, detail="路径不能为空")
    path = os.path.abspath(path)
    if not os.path.exists(path):
        raise HTTPException(status_code=400, detail="路径不存在")
    if not os.path.isfile(path) or not path.lower().endswith(".epub"):
        raise HTTPException(status_code=400, detail="请输入 .epub 文件路径")
    out_dir = os.path.splitext(path)[0] + "_data"
    try:
        result = await asyncio.to_thread(_process_epub_to_out_dir, path, out_dir)
        _drop_book_cache(result["book_id"], result["base_dir"])
        registered = await asyncio.to_thread(_register_published_book, result["book_id"],
                                             result["base_dir"], result["_publication"])
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"导入失败: {e}")
    if not registered:
        raise HTTPException(status_code=409, detail="导入后书籍已被移动、替换或删除")
    return {"success": True, "id": result["book_id"], "directory": result["base_dir"]}

def _create_import_jobs_for_directory(path: str, base_dir: str, sanitize_flag: bool) -> dict:
    jobs: List[str] = []
    errors = []
    for root, directories, files in os.walk(path, onerror=lambda exc: errors.append(str(exc))):
        # 输入路径可能就是书库。另一任务尚未写完的临时转换产物不能当作新书。
        directories[:] = [name for name in directories
                          if not name.startswith((".reader3-import-", ".reader3-convert-"))]
        for name in files:
            ext = os.path.splitext(name)[1].lower()
            if ext in SUPPORTED_EXTS:
                try:
                    jobs.append(_schedule_import(os.path.join(root, name), base_dir, sanitize_flag))
                except Exception as exc:
                    errors.append(f"{name}：{exc}")
    if errors and not jobs:
        raise HTTPException(500, detail="；".join(errors))
    return {"success": True, "jobs": jobs, "count": len(jobs), "errors": errors}


def _import_sanitize(value) -> bool:
    flag = str(value).strip().lower() if value is not None else ""
    if flag not in ("", "true", "false", "0", "1", "on", "off"):
        raise HTTPException(400, detail="sanitize 必须为布尔值")
    return flag in ("true", "1", "on")


@app.post("/api/import/directory")
async def import_directory(request: Request):
    data = await _import_payload(request)
    raw_path = clean_path(data.get("path", ""))
    sanitize_flag = _import_sanitize(data.get("sanitize"))
    if not raw_path:
        raise HTTPException(status_code=400, detail="路径不能为空")
    path = os.path.abspath(raw_path)
    if not os.path.exists(path):
        raise HTTPException(status_code=400, detail="路径不存在")
    if not os.path.isdir(path):
        raise HTTPException(status_code=400, detail="请输入目录路径")
    base_dir = _import_base_directory()
    return await asyncio.to_thread(_create_import_jobs_for_directory, path, base_dir, sanitize_flag)

async def _handle_upload_files(files: List[UploadFile], base_dir: str, sanitize_flag: bool) -> dict:
    jobs: List[str] = []
    errors: List[str] = []
    status_if_empty = 400
    for f in files:
        orig_name = os.path.basename((f.filename or "").replace("\\", "/"))
        if Path(orig_name).suffix.lower() not in SUPPORTED_EXTS:
            errors.append(f"{orig_name}：不支持的文件格式")
            continue
        upload_dir = None
        try:
            upload_dir = Path(tempfile.mkdtemp(prefix="reader3-upload-"))
            target = upload_dir / orig_name
            with target.open("xb") as out:
                while chunk := await f.read(1024 * 1024):
                    out.write(chunk)
                if not out.tell():
                    errors.append(f"{orig_name}：文件为空")
                    continue
            jobs.append(_schedule_import(str(target), base_dir, sanitize_flag, temp_input=True, display_name=orig_name))
            upload_dir = None  # 清理由任务回调接管
        except Exception as e:
            errors.append(f"{orig_name}：{e}")
            status_if_empty = 500
        finally:
            if upload_dir is not None:
                shutil.rmtree(upload_dir, ignore_errors=True)
    if not jobs:
        raise HTTPException(status_code=status_if_empty, detail="；".join(errors) or "没有可导入的文件")
    return {"success": True, "jobs": jobs, "errors": errors}


@app.post("/api/import/upload-books")
async def import_upload_books(files: List[UploadFile] = File(...), sanitize: Optional[str] = Form(None)):
    sanitize_flag = _import_sanitize(sanitize)
    base_dir = _import_base_directory()
    return await _handle_upload_files(files, base_dir, sanitize_flag)

@app.post("/api/import/scan-config")
async def import_scan_config(request: Request):
    def scan():
        errors = []
        candidates = []
        for directory in _configured_book_directories(_current_config(), errors):
            try:
                base = Path(os.path.abspath(directory))
                candidates.extend(p for p in base.iterdir() if os.path.normcase(p.name).endswith("_data"))
            except (OSError, ValueError) as exc:
                errors.append(f"{directory}：{exc}")

        added = []
        # 先枚举目录，再与删除、恢复互斥地核对每本书并一次性提交，不在源目录创建锁。
        with _library_lock, file_lock(BOOKS_INDEX_FILE):
            # 枚举期间可能有其他请求移除了目录，不能用旧扫描结果重新登记。
            current = {_normp(d) for d in _configured_book_directories(_current_config())}
            entries = load_books_index()
            existing = {
                _book_seen_key(e["id"], e.get("directory", ".")): e
                for e in entries if isinstance(e.get("id"), str) and isinstance(e.get("directory", "."), str)
            }
            new_entries = []
            changed = False
            for folder in candidates:
                if _normp(str(folder.parent)) not in current:
                    continue
                try:
                    if not folder.is_dir():
                        continue
                    if not (folder / "book.json").is_file():
                        raise ValueError("缺少 book.json")
                    index = read_book_index(folder / "index.json")
                except (OSError, ValueError) as exc:
                    errors.append(f"{folder}：{exc}")
                    continue
                item = {"id": folder.name, "directory": str(folder.parent)}
                added.append(item)
                previous = existing.get(_book_seen_key(folder.name, str(folder.parent)))
                if previous is None:
                    new_entries.append({**item, "title": index["title"]})
                elif previous.get("title") != index["title"] or previous["id"] != folder.name:
                    previous["id"] = folder.name
                    previous["title"] = index["title"]
                    changed = True
            if new_entries or changed:
                save_books_index(new_entries + entries)
        return {"success": True, "added": added, "errors": errors}

    try:
        return await asyncio.to_thread(scan)
    except (OSError, ValueError) as exc:
        raise HTTPException(500, detail=f"扫描或更新书架索引失败：{exc}") from exc


@app.post("/api/import/retry")
async def import_retry(job_id: str = Query(..., description="要重试的任务ID")):
    try:
        _retry_import_job(job_id)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"重试任务失败: {e}")
    return {"success": True, "job_id": job_id}

@app.get("/api/import/jobs")
async def list_import_jobs():
    revision = _shelf_revision()
    with _jobs_lock:
        items = [j.copy() for j in IMPORT_JOBS.values()]
    for info in items:
        fut = info.pop("future", None)
        # Future 已完成而回调还没有提交书架索引时，仍属正在处理。
        info["running"] = fut is not None and (fut.running() or fut.done())
        info["can_retry"] = info["status"] in ("error", "skipped") and os.path.isfile(info.get("file") or "")
    return {"jobs": items, "library_revision": revision}

# === 备份（回收站） ===
TRASH_DIR = Path("trash_books")
TRASH_INDEX = Path("trash_index.json")

def load_trash_index() -> Dict[str, Any]:
    try:
        with TRASH_INDEX.open(encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    if not isinstance(data, dict):
        raise ValueError("回收站索引格式错误")
    return data

def save_trash_index(data: Dict[str, Any]):
    write_json_atomic(TRASH_INDEX, data)

def _trash_record_key(base_dir: str, book_id: str) -> str:
    return _normp(base_dir) + "|" + os.path.basename(book_id or "")


def _valid_folder_name(name: object) -> bool:
    return (isinstance(name, str) and name.strip() not in ("", ".", "..")
            and name == os.path.basename(name) and "\x00" not in name)


def _delete_targets_from_payload(data: dict) -> List[dict]:
    books = data.get("books", data.get("ids")) if isinstance(data, dict) else None
    if not isinstance(books, list) or not books:
        raise HTTPException(400, detail="请提供要删除的书籍列表")
    targets = []
    for item in books:
        if isinstance(item, str):
            item = {"id": item}
        if not isinstance(item, dict) or not _valid_folder_name(item.get("id")):
            raise HTTPException(400, detail="书籍 ID 无效")
        directory = item.get("directory", "")
        if not isinstance(directory, str) or (directory and not _directory_path(directory)):
            raise HTTPException(400, detail="书籍目录无效")
        revision = item.get("revision")
        if revision is not None and not isinstance(revision, str):
            raise HTTPException(400, detail="书籍版本无效")
        targets.append({"id": item["id"], "directory": directory, "revision": revision})
    return targets


@contextmanager
def _locked_trash():
    try:
        with _library_lock, file_lock(BOOKS_INDEX_FILE):
            yield
    except (OSError, ValueError) as exc:
        raise HTTPException(500, detail=f"备份区读写失败：{exc}") from exc


@app.post("/api/books/delete")
async def delete_books(request: Request):
    try:
        data = await request.json()
    except ValueError as exc:
        raise HTTPException(400, detail="删除参数格式错误") from exc
    targets = _delete_targets_from_payload(data)
    removed = []
    errors = []
    status = 404
    with _locked_trash():
        # 先定位整批目标再移动。重复的旧版 ID 不能在移走第一本后匹配到另一目录。
        directories = []
        if any(not t["directory"] for t in targets):
            _current_config()
            directories = get_book_directories()
        resolved = {}
        for item in targets:
            bid = item["id"]
            base_dir = _resolve_preferred_dir(item["directory"])
            if not base_dir:
                matches = [d for d in directories if (Path(d) / bid / "book.json").is_file()]
                if len(matches) != 1:
                    if matches:
                        status = 409
                        errors.append(f"{bid} 存在多个副本，请指定书籍目录")
                    else:
                        errors.append(f"{bid} 未找到")
                    continue
                base_dir = matches[0]
            key = _normp(os.path.join(base_dir, bid))
            if key in resolved and resolved[key][2] != item["revision"]:
                raise HTTPException(409, detail="同一本书的版本不一致，请刷新书架")
            resolved[key] = (base_dir, bid, item["revision"])

        for base_dir, bid, revision in resolved.values():
            try:
                if not Path(base_dir).is_dir():
                    errors.append(f"{bid} 在 {base_dir} 未找到")
                    continue
                with file_lock(Path(base_dir) / ".reader3-import"):
                    book_path = Path(base_dir) / bid / "book.json"
                    if not book_path.is_file():
                        errors.append(f"{bid} 在 {base_dir} 未找到")
                        continue
                    if revision is not None and (revision == "missing" or revision != _file_revision(book_path)):
                        status = 409
                        errors.append(f"{bid} 已更换，请核对书架后再删除")
                        continue
                    TRASH_DIR.mkdir(exist_ok=True)
                    _move_book_to_trash(base_dir, _disk_book_id(bid, base_dir))
                removed.append(bid)
            except (OSError, ValueError) as exc:
                status = 500
                errors.append(f"{bid}（{base_dir}）移入备份区失败：{exc}")
    if errors and not removed:
        raise HTTPException(status, detail="；".join(errors))
    return {"success": not errors, "removed": removed, "errors": errors}


def _same_volume(src: Path, dst: Path) -> bool:
    return src.stat().st_dev == dst.parent.stat().st_dev


@contextmanager
def _stage_book_transfer(src: Path, dst: Path):
    """同卷只做目录改名。跨卷先复制到目标卷的临时目录，原书保持完整。"""
    if src.is_symlink() or src.resolve() != src.parent.resolve() / src.name:
        raise ValueError("书籍目录是链接，不能移动")
    if _same_volume(src, dst):
        yield src
        return
    with tempfile.TemporaryDirectory(dir=dst.parent, prefix=".reader3-transfer-") as work:
        staged = Path(work) / "book"
        shutil.copytree(src, staged, symlinks=True)
        yield staged


def _verify_transfer(source: Path, target: Path) -> None:
    if set(os.listdir(source)) != set(os.listdir(target)):
        raise ValueError("跨卷复制时书籍文件列表发生变化")
    for original in source.iterdir():
        copied = target / original.name
        if original.is_symlink() or copied.is_symlink():
            valid = original.is_symlink() and copied.is_symlink() and os.readlink(original) == os.readlink(copied)
        elif original.is_dir() and copied.is_dir():
            _verify_transfer(original, copied)
            continue
        else:
            valid = filecmp.cmp(original, copied, shallow=False)
        if not valid:
            raise ValueError(f"跨卷复制校验失败：{original.name}")


@contextmanager
def _publish_book_transfer(src: Path, dst: Path, staged: Path):
    """两边的提交和回滚只用卷内改名，索引提交后才清理源卷副本。"""
    if os.path.lexists(dst):
        raise FileExistsError(f"目标已存在：{dst}")
    staged.rename(dst)
    retired = None
    try:
        if staged != src:
            retired = src.rename(src.with_name(".reader3-moved-" + uuid.uuid4().hex))
            _verify_transfer(retired, dst)
        yield
    except BaseException:
        if retired is not None:
            retired.rename(src)
        dst.rename(staged)
        raise
    if retired is not None:
        shutil.rmtree(retired, ignore_errors=True)


def _move_book_to_trash(base_dir: str, book_id: str) -> None:
    src = Path(base_dir) / book_id
    index = load_book_index(base_dir, book_id)
    if not index:
        raise ValueError("书籍索引缺失或损坏，已保留原书")
    trash = load_trash_index()
    entries = load_books_index()
    key = _trash_record_key(base_dir, book_id)
    dst = TRASH_DIR / book_id
    # 已登记但暂时缺失的目录名仍归旧记录所有，不能交给另一书架的同名书。
    reserved = {os.path.normcase(str(info.get("folder") or old_key))
                for old_key, info in trash.items() if isinstance(info, dict)}
    while key in trash or os.path.lexists(dst) or os.path.normcase(dst.name) in reserved:
        suffix = uuid.uuid4().hex[:8]
        key = f"{_trash_record_key(base_dir, book_id)}|{suffix}"
        dst = TRASH_DIR / f"{fit_import_stem(book_id)}__{suffix}"
    record = {"id": book_id, "original_dir": base_dir, "title": index.get("title") or book_id, "folder": dst.name}
    fields, remaining = split_book_entries(entries, book_id, base_dir)
    if fields:
        record["extra_fields"] = fields

    # 先登记目标，避免移动成功后找不到备份。写盘失败时按相反顺序回滚。
    with _stage_book_transfer(src, dst) as staged:
        record["folder_id"] = list(file_version(staged)[:2])
        save_trash_index({**trash, key: record})
        try:
            with _publish_book_transfer(src, dst, staged):
                if remaining != entries:
                    save_books_index(remaining)
        except (OSError, ValueError):
            if src.exists():
                save_trash_index(trash)
            raise
    _drop_book_cache(book_id, base_dir)

@app.get("/api/books/trash")
async def list_trash():
    with _locked_trash():
        trash = load_trash_index()
        revision = _file_revision(TRASH_INDEX)
    items = []
    for key, info in trash.items():
        if not isinstance(info, dict):
            info = {}
        items.append({
            "key": key,
            "id": info.get("id") or key,
            "title": info.get("title") or "",
            "original_dir": info.get("original_dir") or "",
            "folder": info.get("folder") or key,
        })
    return {"items": items, "revision": revision}


def _check_trash_revision(revision: Optional[str]) -> None:
    # 与读取和修改索引共用书架锁。兼容未传入版本的旧客户端。
    if revision is not None and revision != _file_revision(TRASH_INDEX):
        raise HTTPException(409, detail="备份区已变更，请核对最新列表后重试")

def _trash_folder(key: str, info: dict) -> Path:
    name = info.get("folder") or key
    if not _valid_folder_name(name):
        raise ValueError("备份目录名无效")
    folder = TRASH_DIR / name
    if folder.is_symlink() or folder.resolve() != TRASH_DIR.resolve() / name:
        raise ValueError("备份目录已变更")
    if "folder_id" in info and folder.exists() and info["folder_id"] != list(file_version(folder)[:2]):
        raise ValueError("备份目录已被替换，已保留现有文件")
    return folder


def _available_restore_dir(path: Path) -> Path:
    """重名时仍保留 _data 后缀，目录扫描才能识别恢复的书籍。"""
    if not os.path.lexists(path):
        return path
    stem = path.name[:-5] if os.path.normcase(path.name).endswith("_data") else path.name
    stem = fit_import_stem(stem)
    for n in range(1, 1000):
        suffix = "" if n == 1 else f"_{n}"
        cand = path.with_name(f"{stem}_restored{suffix}_data")
        if not os.path.lexists(cand):
            return cand
    raise HTTPException(status_code=409, detail="恢复目录已存在")


@app.post("/api/books/trash/restore")
async def restore_trash(id: str = Body(..., embed=True), revision: Optional[str] = None):
    # 读取备份和选择恢复路径也必须在同一个锁内，防止同时恢复时选中相同的目标。
    with _locked_trash():
        _check_trash_revision(revision)
        trash = load_trash_index()
        info = trash.get(id)
        if not isinstance(info, dict):
            raise HTTPException(status_code=404, detail="未找到备份项")
        src = _trash_folder(id, info)
        if not src.is_dir():
            raise HTTPException(status_code=404, detail="备份目录不存在")
        index = load_book_index(str(TRASH_DIR), src.name)
        if not index or not (src / "book.json").is_file():
            raise HTTPException(409, detail="书籍文件或索引不完整，已保留备份")
        base_dir = info.get("original_dir", ".")
        book_name = info.get("id") or src.name
        if not _valid_folder_name(book_name) or not isinstance(base_dir, str) or not base_dir.strip():
            raise HTTPException(409, detail="原书籍目录无效，已保留备份")
        try:
            library = Path(base_dir)
            library.mkdir(parents=True, exist_ok=True)
            with file_lock(library / ".reader3-import"):
                dst = _available_restore_dir(library / book_name)
                entries = load_books_index()
                had_index = Path(BOOKS_INDEX_FILE).exists()
                fields = info.get("extra_fields", {})
                if not isinstance(fields, dict):
                    raise HTTPException(409, detail="备份索引字段无效，已保留备份")
                if dst.name != book_name and "progress_origin" not in fields:
                    # 旧书与新书同时占用一个名称时，只有能区分双方才可沿用旧进度。
                    original = load_book_index(str(library), book_name) or {}
                    if index.get("progress_id") != original.get("progress_id"):
                        fields = {**fields, "progress_origin": {
                            "id": book_name, "progress_id": index.get("progress_id", "")
                        }}
                with _stage_book_transfer(src, dst) as staged:
                    add_to_books_index(dst.name, str(library.absolute()), index["title"], extra_fields=fields)
                    try:
                        with _publish_book_transfer(src, dst, staged):
                            trash.pop(id)
                            save_trash_index(trash)
                    except (OSError, ValueError):
                        if src.exists():
                            _rollback_books_index(entries, had_index=had_index)
                        raise
        except (OSError, ValueError) as exc:
            raise HTTPException(500, detail=f"恢复 {book_name} 失败: {exc}") from exc
    return {"success": True, "id": dst.name, "directory": str(library.absolute())}

@app.post("/api/books/trash/clear")
async def clear_trash(revision: Optional[str] = None):
    with _locked_trash():
        _check_trash_revision(revision)
        trash = load_trash_index()
        if not trash:
            return {"success": True}
        # 删除不可逆，先验证索引可原子写入。只操作已登记的备份，保留未登记内容。
        save_trash_index(trash)
        failures = []
        remaining = {}
        for key, info in trash.items():
            try:
                if not isinstance(info, dict):
                    raise ValueError("备份记录无效")
                item = _trash_folder(key, info)
                if item.exists():
                    shutil.rmtree(item)
            except (OSError, ValueError) as exc:
                remaining[key] = info
                failures.append(f"{key}（{exc}）")
        if remaining != trash:
            save_trash_index(remaining)
    if failures:
        raise HTTPException(500, detail=f"无法清除备份项: {', '.join(failures)}")
    return {"success": True}


# === GPT-SoVITS 代理 API (避免跨域问题) ===

def _trained_models(base: Path, engine: str, extension: str) -> list:
    models = []
    for suffix in ("", "_v2", "_v2Pro", "_v2ProPlus", "_v3", "_v4"):
        directory = base / f"{engine}_weights{suffix}"
        try:
            files = sorted(directory.iterdir(), key=lambda item: item.name.casefold())
        except FileNotFoundError:
            continue
        for file in files:
            if file.suffix.lower() == extension and file.is_file():
                # 保留相对路径，语音服务和阅读器可能使用不同的工作目录。
                models.append({"name": f"[{directory.name}] {file.name}", "path": file.relative_to(base).as_posix()})
    return models


def _scan_trained_models(model_dir: str) -> dict:
    base = Path(clean_path(model_dir) or ".")
    if not base.is_dir():
        raise HTTPException(400, detail="阅读器无法访问模型扫描目录，请检查路径")
    return {
        "gpt_models": _trained_models(base, "GPT", ".ckpt"),
        "sovits_models": _trained_models(base, "SoVITS", ".pth"),
    }


@app.get("/api/gptsovits/models")
async def get_gptsovits_models(model_dir: str = Query(".", description="模型扫描根目录")):
    """获取 GPT-SoVITS 训练模型列表"""
    try:
        return await asyncio.to_thread(_scan_trained_models, model_dir)
    except (OSError, ValueError) as exc:
        raise HTTPException(400, detail=f"扫描模型目录失败：{exc}") from exc


# 全局 HTTP 客户端（复用连接，限制最大连接数防止耗尽资源）
HTTP_MAX_KEEPALIVE_CONNECTIONS = 20
HTTP_MAX_CONNECTIONS = 50
HTTP_CLIENT = httpx.AsyncClient(
    timeout=300.0,
    limits=httpx.Limits(
        max_keepalive_connections=HTTP_MAX_KEEPALIVE_CONNECTIONS,
        max_connections=HTTP_MAX_CONNECTIONS,
    ),
)

@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        yield
    finally:
        try:
            flush_reading_progress()
        except Exception as e:
            print(f"退出前保存朗读进度失败: {e}")
        try:
            await asyncio.to_thread(_shutdown_imports)
        finally:
            await HTTP_CLIENT.aclose()

app.router.lifespan_context = lifespan

@app.get("/@vite/client")
async def vite_client_stub():
    return Response(content="", media_type="application/javascript")


async def _gptsovits_command(api_url: str, endpoint: str, params: dict):
    base = api_url.strip().rstrip("/")
    if not base:
        raise HTTPException(400, detail="GPT-SoVITS API 地址不能为空")
    if "weights_path" in params:
        params["weights_path"] = clean_path(params["weights_path"])
        if not params["weights_path"]:
            raise HTTPException(400, detail="模型路径不能为空")
    try:
        response = await HTTP_CLIENT.get(
            f"{base}/{endpoint}", params=params, timeout=10.0 if endpoint == "control" else 300.0
        )
    except (httpx.InvalidURL, httpx.UnsupportedProtocol) as exc:
        raise HTTPException(400, detail="GPT-SoVITS API 地址无效") from exc
    except httpx.TimeoutException as exc:
        raise HTTPException(504, detail="GPT-SoVITS 请求超时") from exc
    except httpx.ConnectError as exc:
        raise HTTPException(503, detail="无法连接到 GPT-SoVITS 服务") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, detail=f"GPT-SoVITS 请求失败：{exc}") from exc

    # api_v2 的控制命令允许空响应，权重切换返回 success 或 {"message": "success"}。
    try:
        data = response.json()
    except ValueError:
        data = response.text.strip()
    if isinstance(data, dict):
        message = data.get("message") or data.get("detail")
        error = data.get("Exception") or data.get("error")
        confirmed = data.get("success", str(message).lower() in ("success", "ok")) is True and not error
        if error:
            message = f"{message}：{error}" if message else str(error)
    else:
        message = data if isinstance(data, str) else ""
        confirmed = message.lower() in ("success", "ok") or (endpoint == "control" and data in (None, ""))
    if not response.is_success or not confirmed:
        status = response.status_code if response.is_error else 502
        raise HTTPException(status, detail=str(message)[:500] if message else "GPT-SoVITS 未确认命令成功")


@app.get("/api/gptsovits/set_gpt_weights")
async def set_gpt_weights(
    api_url: str = Query("http://127.0.0.1:9880"),
    weights_path: str = Query(..., description="GPT 模型路径")
):
    """切换 GPT 模型 (代理请求避免跨域)"""
    await _gptsovits_command(api_url, "set_gpt_weights", {"weights_path": weights_path})
    return {"success": True, "message": "GPT 模型切换成功"}


@app.get("/api/gptsovits/set_sovits_weights")
async def set_sovits_weights(
    api_url: str = Query("http://127.0.0.1:9880"),
    weights_path: str = Query(..., description="SoVITS 模型路径")
):
    """切换 SoVITS 模型 (代理请求避免跨域)"""
    await _gptsovits_command(api_url, "set_sovits_weights", {"weights_path": weights_path})
    return {"success": True, "message": "SoVITS 模型切换成功"}


@app.get("/api/gptsovits/control")
async def gptsovits_control(
    api_url: str = Query("http://127.0.0.1:9880"),
    command: str = Query(..., description="命令: restart/exit")
):
    """GPT-SoVITS 服务控制 (代理请求避免跨域)"""
    if command not in ("restart", "exit"):
        raise HTTPException(400, detail="命令必须为 restart 或 exit")
    await _gptsovits_command(api_url, "control", {"command": command})
    return {"success": True}


# === Index-TTS 代理 API ===

@app.get("/api/indextts/uploaded_audios")
async def indextts_uploaded_audios(api_url: str = Query(..., description="IndexTTS2 API 地址")):
    return await _index_management(api_url, "GET", "uploaded_audios")


@app.get("/api/indextts/presets")
async def indextts_list_presets(api_url: str = Query(..., description="IndexTTS2 API 地址")):
    return await _index_management(api_url, "GET", "presets")


@app.post("/api/indextts/presets")
async def indextts_save_preset(
    preset: dict = Body(...),
    api_url: str = Query(..., description="IndexTTS2 API 地址")
):
    return await _index_management(api_url, "POST", "presets", json=preset)


@app.delete("/api/indextts/presets/{name}")
async def indextts_delete_preset(
    name: str,
    api_url: str = Query(..., description="IndexTTS2 API 地址")
):
    return await _index_management(api_url, "DELETE", "presets/" + quote(name, safe=""))


@app.get("/api/indextts/control")
async def indextts_control(
    api_url: str = Query(..., description="IndexTTS2 API 地址"),
    command: str = Query(..., description="命令: restart/exit")
):
    """IndexTTS 服务控制"""
    try:
        api_url = api_url.rstrip("/")
        resp = await HTTP_CLIENT.get(f"{api_url}/control", params={"command": command}, timeout=5.0)
        if 200 <= resp.status_code < 300:
            return {"success": True}
        try:
            data = resp.json()
            msg = data.get("message") or resp.text or "控制请求失败"
        except Exception:
            msg = resp.text or "控制请求失败"
        return {"success": False, "message": msg}
    except httpx.ConnectError:
        return {"success": False, "message": "无法连接到 IndexTTS 服务"}
    except Exception as e:
        return {"success": False, "message": str(e)}

@app.get("/api/indextts/projects")
async def indextts_projects(api_url: str = Query(..., description="IndexTTS2 API 地址")):
    """获取 IndexTTS 项目列表"""
    return await _index_management(api_url, "GET", "projects")


# === TTS API ===

def _merge_kwargs_to_config(base_config: dict, kwargs: dict, keys: list) -> dict:
    """将 kwargs 中非 None 的参数合并到配置字典中，减少重复的逐字段赋值"""
    config = dict(base_config)
    for key in keys:
        val = kwargs.get(key)
        if val is not None:
            config[key] = val
    return config


async def _tts_edge_handler(text: str, tts_config: dict, **kwargs: Any):
    edge_config = _merge_kwargs_to_config(
        tts_config.get("edge", {}), kwargs,
        ["voice", "rate", "volume", "pitch"]
    )
    return await tts_edge(text, edge_config)


async def _tts_gptsovits_handler(text: str, tts_config: dict, **kwargs: Any):
    gptsovits_config = _merge_kwargs_to_config(
        tts_config.get("gptsovits", {}), kwargs,
        ["api_url", "method", "ref_audio_path", "prompt_text", "prompt_lang",
         "text_lang", "top_k", "top_p", "temperature", "text_split_method",
         "batch_size", "split_bucket", "speed_factor", "streaming_mode",
         "media_type", "seed", "parallel_infer", "repetition_penalty", "sample_steps"]
    )
    return await tts_gptsovits(text, gptsovits_config)


async def _tts_indextts_handler(text: str, tts_config: dict, **kwargs: Any):
    indextts_config = _merge_kwargs_to_config(
        tts_config.get("indextts", {}), kwargs,
        ["api_url", "spk_audio_prompt", "emo_audio_prompt", "emo_alpha",
         "emo_vector", "use_emo_text", "emo_text", "use_random",
         "output_format", "audio_bitdepth", "max_text_tokens_per_segment",
         "interval_silence_ms", "resume_project", "split_bucket",
         "bucket_threshold", "do_sample", "top_p", "top_k", "temperature",
         "length_penalty", "num_beams", "repetition_penalty", "max_mel_tokens"]
    )
    return await tts_indextts(text, indextts_config)


TTS_HANDLERS: Dict[str, Any] = {
    "edge": _tts_edge_handler,
    "gptsovits": _tts_gptsovits_handler,
    "indextts": _tts_indextts_handler,
}


def _raise_tts_http_error(status_code: int, error_code: str, message: str) -> None:
    raise HTTPException(status_code=status_code, detail={"error_code": error_code, "message": message})


@app.get("/api/tts/speak")
async def tts_speak(
    text: str = Query(..., description="要朗读的文本"),
    engine: str = Query("edge", description="TTS 引擎: edge/gptsovits/indextts"),
    voice: Optional[str] = Query(None, description="Edge TTS 语音"),
    rate: Optional[str] = Query(None, description="Edge TTS 语速"),
    volume: Optional[str] = Query(None, description="Edge TTS 音量"),
    pitch: Optional[str] = Query(None, description="Edge TTS 音调"),
    api_url: Optional[str] = Query(None, description="GPT-SoVITS/Index-TTS API 地址"),
    method: Optional[str] = Query(None, description="请求方式: GET/POST"),
    ref_audio_path: Optional[str] = Query(None, description="参考音频路径"),
    prompt_text: Optional[str] = Query(None, description="参考音频文本"),
    prompt_lang: Optional[str] = Query(None, description="参考音频语言"),
    text_lang: Optional[str] = Query(None, description="文本语言"),
    top_k: Optional[int] = Query(None, description="Top K 采样"),
    top_p: Optional[float] = Query(None, description="Top P 采样"),
    temperature: Optional[float] = Query(None, description="温度"),
    text_split_method: Optional[str] = Query(None, description="文本分割方法"),
    batch_size: Optional[int] = Query(None, description="批次大小"),
    split_bucket: Optional[bool] = Query(None, description="分桶处理"),
    speed_factor: Optional[float] = Query(None, description="语速因子"),
    streaming_mode: Optional[bool] = Query(None, description="流式模式"),
    media_type: Optional[str] = Query(None, description="输出格式: wav/raw/ogg/aac"),
    seed: Optional[int] = Query(None, description="随机种子"),
    parallel_infer: Optional[bool] = Query(None, description="并行推理"),
    repetition_penalty: Optional[float] = Query(None, description="重复惩罚"),
    sample_steps: Optional[int] = Query(None, description="采样步数 (V3)"),
    spk_audio_prompt: Optional[str] = Query(None, description="IndexTTS2 说话人参考音频路径"),
    emo_audio_prompt: Optional[str] = Query(None, description="IndexTTS2 情感参考音频路径"),
    emo_alpha: Optional[float] = Query(None, description="IndexTTS2 情感强度"),
    use_emo_text: Optional[bool] = Query(None, description="IndexTTS2 是否使用情感文本"),
    emo_text: Optional[str] = Query(None, description="IndexTTS2 情感文本"),
    output_format: Optional[str] = Query(None, description="IndexTTS2 输出格式"),
    audio_bitdepth: Optional[str] = Query(None, description="IndexTTS2 采样深度"),
    max_text_tokens_per_segment: Optional[int] = Query(None, description="IndexTTS2 每段最大文本token数"),
    interval_silence_ms: Optional[int] = Query(None, description="IndexTTS2 片间静音毫秒"),
    length_penalty: Optional[float] = Query(None, description="IndexTTS2 长度惩罚"),
    num_beams: Optional[int] = Query(None, description="IndexTTS2 Beam 数量"),
    use_random: Optional[bool] = Query(None, description="IndexTTS2 是否使用随机"),
    do_sample: Optional[bool] = Query(None, description="IndexTTS2 是否采样"),
    emo_vector: Optional[str] = Query(None, description="IndexTTS2 情感向量(JSON)"),
    resume_project: Optional[bool] = Query(None, description="IndexTTS2 恢复项目"),
    bucket_threshold: Optional[float] = Query(None, description="IndexTTS2 分桶阈值"),
    max_mel_tokens: Optional[int] = Query(None, description="IndexTTS2 最大 mel token 数"),
):
    tts_config = _current_config().get("tts", {})
    handler = TTS_HANDLERS.get(engine)
    if handler is None:
        _raise_tts_http_error(400, "UNSUPPORTED_TTS_ENGINE", f"不支持的 TTS 引擎: {engine}")
    
    # 解析 emo_vector JSON 字符串
    parsed_emo_vector = None
    if engine == "indextts" and emo_vector:
        try:
            parsed_emo_vector = json.loads(emo_vector)
            if not isinstance(parsed_emo_vector, list) or not all(
                type(value) in (int, float) and math.isfinite(value) for value in parsed_emo_vector
            ):
                raise ValueError
        except (ValueError, TypeError, OverflowError):
            _raise_tts_http_error(422, "INDEXTTS_INVALID_EMO_VECTOR", "情感向量必须是 JSON 数字数组")

    return await handler(
        text,
        tts_config,
        api_url=api_url,
        method=method,
        ref_audio_path=ref_audio_path,
        prompt_text=prompt_text,
        prompt_lang=prompt_lang,
        text_lang=text_lang,
        top_k=top_k,
        top_p=top_p,
        temperature=temperature,
        text_split_method=text_split_method,
        batch_size=batch_size,
        split_bucket=split_bucket,
        bucket_threshold=bucket_threshold,
        speed_factor=speed_factor,
        streaming_mode=streaming_mode,
        media_type=media_type,
        seed=seed,
        parallel_infer=parallel_infer,
        repetition_penalty=repetition_penalty,
        sample_steps=sample_steps,
        spk_audio_prompt=spk_audio_prompt,
        emo_audio_prompt=emo_audio_prompt,
        emo_alpha=emo_alpha,
        emo_vector=parsed_emo_vector,
        use_emo_text=use_emo_text,
        emo_text=emo_text,
        use_random=use_random,
        do_sample=do_sample,
        output_format=output_format,
        audio_bitdepth=audio_bitdepth,
        max_text_tokens_per_segment=max_text_tokens_per_segment,
        interval_silence_ms=interval_silence_ms,
        resume_project=resume_project,
        length_penalty=length_penalty,
        num_beams=num_beams,
        max_mel_tokens=max_mel_tokens,
        voice=voice,
        rate=rate,
        volume=volume,
        pitch=pitch,
    )


async def tts_edge(text: str, config: dict):
    """Microsoft Edge TTS
    
    参数说明:
    - voice: 语音名称，如 zh-CN-XiaoxiaoNeural
    - rate: 语速，如 +50% 或 -30%
    - volume: 音量，如 +50% 或 -30%
    - pitch: 音调，如 +50Hz 或 -30Hz
    """
    try:
        import edge_tts
    except ImportError:
        _raise_tts_http_error(500, "EDGE_NOT_INSTALLED", "请安装 edge-tts: pip install edge-tts")
    
    voice = config.get("voice", "zh-CN-XiaoxiaoNeural")
    rate = config.get("rate", "+0%")
    volume = config.get("volume", "+0%")
    pitch = config.get("pitch", "+0Hz")
    
    communicate = edge_tts.Communicate(
        text,
        voice,
        rate=rate,
        volume=volume,
        pitch=pitch
    )
    
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=".mp3") as tmp:
            tmp_path = tmp.name
        await communicate.save(tmp_path)
    except Exception as e:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except Exception:
                pass
        _raise_tts_http_error(500, "EDGE_SYNTH_ERROR", f"Edge TTS 合成失败: {e}")
    
    def iterfile():
        try:
            with open(tmp_path, "rb") as f:
                yield from f
        finally:
            try:
                os.unlink(tmp_path)
            except Exception:
                pass
    
    return StreamingResponse(iterfile(), media_type="audio/mpeg")


def _gpt_upstream_error(response: httpx.Response) -> None:
    """区分需要修改设置的异常和可以重试的服务异常。"""
    try:
        data = response.json()
    except ValueError:
        data = None
    detail = response.text[:500]
    if isinstance(data, dict):
        detail = str(data.get("Exception") or data.get("detail") or data.get("message") or detail)[:500]
    status = response.status_code if response.is_client_error else 502
    reason = detail.lower()
    if ("ref_audio_path" in reason or "reference audio" in reason or "参考音频" in reason
            or ("not exists" in reason and any(ext in reason for ext in REFERENCE_AUDIO_EXTS))):
        _raise_tts_http_error(status, "GPTSOVITS_REFERENCE_ERROR",
                              "请检查参考音频。路径必须能在运行 GPT-SoVITS 的机器上读取，端口转发不会同步文件。" + detail)
    if "nonetype" in reason and "model" in reason:
        _raise_tts_http_error(502, "GPTSOVITS_MODEL_ERROR",
                              "GPT-SoVITS 模型不可用，请检查语音服务的模型加载状态和推理日志。" + detail)
    code = "GPTSOVITS_CONFIG_ERROR" if status in (404, 405, 422) or "not supported" in reason else "GPTSOVITS_HTTP_ERROR"
    _raise_tts_http_error(status, code, f"GPT-SoVITS 请求失败: {detail}")


def _gpt_possible_error_frame(data: bytes) -> bool:
    # 部分 GPT-SoVITS 版本在推理异常时先返回 1 秒 16 kHz 单声道静音，再抛出异常。
    return (46 <= len(data) <= 32044 and data[36:40] == b"data"
            and int.from_bytes(data[22:24], "little") == 1
            and int.from_bytes(data[24:28], "little") == 16000
            and int.from_bytes(data[34:36], "little") == 16 and not any(data[44:]))


def _validate_gpt_audio(data: bytes, media: str, *, complete: bool):
    if not data or (media == "wav" and (
            len(data) < 46 or data[:4] != b"RIFF" or data[8:12] != b"WAVE"
            or (complete and not _audio_media_type(data[:44], len(data))))):
        _raise_tts_http_error(502, "GPTSOVITS_BAD_AUDIO", "GPT-SoVITS 返回的音频为空、格式错误或不完整")
    if media == "wav" and len(data) == 32044 and _gpt_possible_error_frame(data):
        _raise_tts_http_error(502, "GPTSOVITS_MODEL_ERROR",
                              "GPT-SoVITS 只返回了 1 秒静音，请检查语音服务的推理日志")


class _GPTAudioStream(StreamingResponse):
    """转交上游流的所有权。下游连接提前关闭或发送失败时也释放上游。"""
    def __init__(self, response, first, chunks, **kwargs):
        self.upstream = response

        async def audio():
            yield first
            async for chunk in chunks:
                yield chunk

        super().__init__(audio(), **kwargs)

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self.upstream.aclose()


async def _gpt_audio_request(url, method, params):
    streaming = params["streaming_mode"]
    media = params["media_type"]
    payload = {"params": params} if method == "GET" else {"json": params}
    request = HTTP_CLIENT.build_request(method, url, **payload)
    response = await HTTP_CLIENT.send(request, stream=streaming)
    try:
        if not response.is_success:
            await response.aread()
            _gpt_upstream_error(response)
        mime = response.headers.get("content-type", "").lower().split(";")[0].strip()
        if mime and not mime.startswith("audio/") and mime != "application/octet-stream":
            _raise_tts_http_error(502, "GPTSOVITS_BAD_AUDIO", "GPT-SoVITS 未返回音频，请检查服务地址和模型状态")
        headers = {}
        if rate := response.headers.get("x-audio-sample-rate"):
            headers["X-Audio-Sample-Rate"] = rate
        if not streaming:
            _validate_gpt_audio(response.content, media, complete=True)
            return Response(response.content, media_type=f"audio/{media}", headers=headers)

        # HTTP 200 可能先于模型推理结果到达。发出浏览器响应头前，至少等到首个采样。
        chunks = response.aiter_bytes()
        first = bytearray()
        try:
            async for chunk in chunks:
                first.extend(chunk)
                if media != "wav" or (len(first) >= 46 and not _gpt_possible_error_frame(first)):
                    break
        except httpx.RemoteProtocolError:
            if media != "wav":
                raise
            if len(first) >= 46:
                _validate_gpt_audio(first, media, complete=False)
            # 旧版服务的生成器可能在第一段前直接断开。仅在尚未播出时用完整响应取回音频或具体错误。
            await response.aclose()
            return await _gpt_audio_request(url, method, {**params, "streaming_mode": False})
        _validate_gpt_audio(first, media, complete=False)
        headers["X-TTS-Streaming"] = "1"
        result = _GPTAudioStream(response, bytes(first), chunks, media_type=f"audio/{media}", headers=headers)
        response = None  # 已移交给 _GPTAudioStream
        return result
    finally:
        if response is not None:
            await response.aclose()


async def tts_gptsovits(text: str, config: dict):
    """GPT-SoVITS TTS
    
    完整参数说明 (参考官方 API 文档 api_v2.py):
    - api_url: API 地址，默认 http://127.0.0.1:9880
    - method: 请求方式 GET/POST
    - text_lang: 文本语言 (zh/en/ja/all_zh/all_ja)
    - ref_audio_path: 参考音频路径（必需）
    - prompt_text: 参考音频的文本内容
    - prompt_lang: 参考音频的语言
    - top_k: Top-K 采样参数 (默认 5)
    - top_p: Top-P 采样参数 (默认 1)
    - temperature: 温度参数 (默认 1)
    - text_split_method: 文本分割方法 (cut0-cut5)
    - batch_size: 批次大小 (默认 1)
    - batch_threshold: 批次分割阈值 (默认 0.75)
    - split_bucket: 是否分桶 (默认 True)
    - speed_factor: 语速因子 (默认 1.0)
    - fragment_interval: 音频片段间隔 (默认 0.3)
    - seed: 随机种子 (默认 -1)
    - media_type: 输出格式 wav/raw/ogg/aac (默认 wav)
    - streaming_mode: 流式模式 (默认 False)
    - parallel_infer: 并行推理 (默认 True)
    - repetition_penalty: 重复惩罚 (默认 1.35)
    - sample_steps: 采样步数 V3 (默认 32)
    - super_sampling: 超采样 V3 (默认 False)
    """
    api_url = (config.get("api_url", "http://127.0.0.1:9880") or "").strip().rstrip("/")
    method = (config.get("method") or "POST").strip().upper()
    streaming_mode = config.get("streaming_mode", False)
    if method not in ("GET", "POST") or not api_url.lower().startswith(("http://", "https://")):
        _raise_tts_http_error(400, "GPTSOVITS_CONFIG_ERROR", "请检查 GPT-SoVITS 服务地址和请求方式")
    # 保留旧调用方默认的 raw 流，阅读器显式请求带采样率的 WAV。
    media_type = config.get("media_type") or ("raw" if streaming_mode else "wav")
    if media_type not in ("raw", "wav", "aac", "ogg"):
        _raise_tts_http_error(400, "GPTSOVITS_CONFIG_ERROR", "不支持的 GPT-SoVITS 输出格式")
    
    # 构建请求参数
    params = {
        "text": text,
        "text_lang": config.get("text_lang", "zh"),
        "prompt_lang": config.get("prompt_lang", "zh"),
        "streaming_mode": streaming_mode,
        "media_type": media_type,
    }
    
    # 必需参数：参考音频
    ref_audio = clean_path(config.get("ref_audio_path") or "")
    if not ref_audio:
        _raise_tts_http_error(400, "GPTSOVITS_REFERENCE_ERROR", "请选择或填写 GPT-SoVITS 服务端可读取的参考音频路径")
    params["ref_audio_path"] = ref_audio
    
    # 可选参数：参考文本
    prompt_text = config.get("prompt_text", "")
    if prompt_text:
        params["prompt_text"] = prompt_text
    
    # 采样参数
    params["top_k"] = config.get("top_k", 5)
    params["top_p"] = config.get("top_p", 1)
    params["temperature"] = config.get("temperature", 1)
    
    # 文本处理参数
    params["text_split_method"] = config.get("text_split_method", "cut5")
    params["batch_size"] = config.get("batch_size", 1)
    params["batch_threshold"] = config.get("batch_threshold", 0.75)
    params["split_bucket"] = config.get("split_bucket", True)
    
    # 输出参数
    params["speed_factor"] = config.get("speed_factor", 1.0)
    params["fragment_interval"] = config.get("fragment_interval", 0.3)
    
    # 其他参数
    params["seed"] = config.get("seed", -1)
    params["parallel_infer"] = config.get("parallel_infer", True)
    params["repetition_penalty"] = config.get("repetition_penalty", 1.35)
    params["sample_steps"] = config.get("sample_steps", 32)
    params["super_sampling"] = config.get("super_sampling", False)
    
    try:
        return await _gpt_audio_request(f"{api_url}/tts", method, params)
    except HTTPException:
        raise
    except (httpx.InvalidURL, httpx.UnsupportedProtocol):
        _raise_tts_http_error(400, "GPTSOVITS_CONFIG_ERROR", "GPT-SoVITS 服务地址无效")
    except httpx.TimeoutException:
        _raise_tts_http_error(504, "GPTSOVITS_TIMEOUT", "GPT-SoVITS 请求超时，请尝试缩短文本长度")
    except httpx.ConnectError:
        _raise_tts_http_error(503, "GPTSOVITS_CONNECT_ERROR", "无法连接到 GPT-SoVITS 服务，请确认服务已启动")
    except httpx.RequestError as e:
        _raise_tts_http_error(502, "GPTSOVITS_HTTP_ERROR", f"GPT-SoVITS 响应中断: {e}")
    except Exception as e:
        _raise_tts_http_error(500, "GPTSOVITS_UNKNOWN_ERROR", f"GPT-SoVITS 请求失败: {e}")


async def tts_indextts(text: str, config: dict):
    """IndexTTS2

    参数说明:
    - api_url: API 地址，默认 http://127.0.0.1:9881
    - spk_audio_prompt: 说话人参考音频路径（从 config 中读取）
    """
    api_url = (config.get("api_url") or "http://127.0.0.1:9881").rstrip("/")

    spk_audio_prompt = config.get("spk_audio_prompt") or ""
    if not spk_audio_prompt:
        _raise_tts_http_error(
            400,
            "INDEXTTS_MISSING_SPK_PROMPT",
            "IndexTTS2 需要配置 spk_audio_prompt（说话人参考音频路径）",
        )

    check_local = False
    is_windows_local_path = False
    try:
        parsed = urlparse(api_url)
        host = (parsed.hostname or "").lower()
        if host in ("127.0.0.1", "localhost"):
            check_local = True
    except Exception:
        check_local = True

    try:
        if os.name == "nt":
            if len(spk_audio_prompt) >= 3 and spk_audio_prompt[1] == ":" and spk_audio_prompt[2] in ("\\", "/"):
                is_windows_local_path = True
    except Exception:
        is_windows_local_path = False

    if (not check_local) and is_windows_local_path:
        _raise_tts_http_error(
            400,
            "INDEXTTS_REMOTE_WINDOWS_PATH",
            "检测到使用 Windows 本机路径作为远程 IndexTTS2 参考音频路径，请勾选“上传参考音频到服务器”并重新选择文件",
        )

    # 移除本地文件检查，直接由 IndexTTS 服务端校验
    # if check_local and not os.path.exists(spk_audio_prompt):
    #     _raise_tts_http_error(
    #         400,
    #         "INDEXTTS_SPK_NOT_FOUND",
    #         f"IndexTTS2 说话人参考音频不存在: {spk_audio_prompt}",
    #     )

    payload = {
        "text": text,
        "spk_audio_prompt": spk_audio_prompt,
    }

    emo_audio_prompt = config.get("emo_audio_prompt")
    if emo_audio_prompt:
        if (not check_local) and is_windows_local_path:
            _raise_tts_http_error(
                400,
                "INDEXTTS_REMOTE_WINDOWS_PATH",
                "检测到使用 Windows 本机路径作为远程 IndexTTS2 参考音频路径，请勾选“上传参考音频到服务器”并重新选择文件",
            )
        # 移除本地文件检查，直接由 IndexTTS 服务端校验
        # if check_local and not os.path.exists(emo_audio_prompt):
        #     _raise_tts_http_error(
        #         400,
        #         "INDEXTTS_EMO_NOT_FOUND",
        #         f"IndexTTS2 情感参考音频不存在: {emo_audio_prompt}",
        #     )
        payload["emo_audio_prompt"] = emo_audio_prompt

    # 批量填充可选参数
    _optional_keys = [
        "emo_alpha", "use_emo_text", "emo_text", "use_random", "emo_vector",
        "output_format", "audio_bitdepth", "resume_project", "split_bucket",
        "bucket_threshold", "max_text_tokens_per_segment", "interval_silence_ms",
        "do_sample", "top_p", "top_k", "temperature", "length_penalty",
        "num_beams", "repetition_penalty", "max_mel_tokens",
    ]
    for key in _optional_keys:
        val = config.get(key)
        if val is not None:
            payload[key] = val

    try:
        response = await HTTP_CLIENT.post(f"{api_url}/tts", json=payload)
        response.raise_for_status()

        content_type = response.headers.get("content-type", "audio/wav")
        return StreamingResponse(iter([response.content]), media_type=content_type)
    except httpx.TimeoutException:
        _raise_tts_http_error(504, "INDEXTTS_TIMEOUT", "IndexTTS2 请求超时，请尝试缩短文本长度或稍后重试")
    except httpx.ConnectError as e:
        _raise_tts_http_error(503, "INDEXTTS_CONNECT_ERROR", f"无法连接到 IndexTTS2 服务: {e}")
    except httpx.HTTPStatusError as e:
        error_detail = e.response.text if e.response else str(e)
        print(f"IndexTTS2 请求失败: {error_detail}")
        status = e.response.status_code if e.response.is_client_error else 502
        _raise_tts_http_error(status, "INDEXTTS_HTTP_ERROR", f"IndexTTS2 请求失败: {error_detail}")
    except Exception as e:
        _raise_tts_http_error(500, "INDEXTTS_UNKNOWN_ERROR", f"IndexTTS2 请求失败: {e}")


@app.get("/api/tts/voices")
async def get_tts_voices():
    """获取可用的 Edge TTS 语音列表"""
    try:
        import edge_tts
        voices = await edge_tts.list_voices()
        # 只返回中文语音
        zh_voices = [v for v in voices if v["Locale"].startswith("zh-")]
        return {"voices": zh_voices}
    except ImportError:
        return {"voices": [], "error": "edge-tts 未安装"}
    except Exception as e:
        return {"voices": [], "error": str(e)}


if __name__ == "__main__":
    print("正在启动服务器: http://127.0.0.1:8123")
    print(f"书籍目录: {get_book_directories()}")
    
    # 尝试禁用 Windows 控制台 QuickEdit 模式，防止点击控制台导致服务器暂停
    if os.name == 'nt':
        try:
            kernel32 = ctypes.windll.kernel32
            # ENABLE_QUICK_EDIT_MODE = 0x0040
            # STD_INPUT_HANDLE = -10
            hInput = kernel32.GetStdHandle(-10)
            mode = ctypes.c_uint()
            if kernel32.GetConsoleMode(hInput, ctypes.byref(mode)):
                # 移除 QuickEdit 模式位
                mode.value &= ~0x0040
                # 移除 Insert 模式位 (0x0020)
                mode.value &= ~0x0020
                kernel32.SetConsoleMode(hInput, mode)
                print("✅ 已禁用 Windows 控制台快速编辑模式")
        except Exception as e:
            print(f"⚠️ 禁用快速编辑模式失败: {e}")
            
    uvicorn.run(app, host="127.0.0.1", port=8123)
