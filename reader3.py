"""
将 EPUB 文件解析为结构化对象，用于通过 Web 界面提供阅读服务。
"""

import hashlib
import os
import json
import posixpath
import re
import shutil
import tempfile
import uuid
from dataclasses import dataclass, field, asdict
from contextlib import contextmanager
from pathlib import Path
from typing import List, Dict, Iterator, Optional
from datetime import datetime
from urllib.parse import unquote

import ebooklib
from ebooklib import epub
from bs4 import BeautifulSoup, Comment
from book_index_utils import file_lock, file_version, norm_path, read_book_index

# 影响正文、目录或图片的解析规则变化时递增。保留旧版 book.json 的读取兼容性。
PARSER_REVISION = 4

# --- 数据结构 ---

@dataclass
class ChapterContent:
    """
    表示 EPUB 中的物理文件（Spine 项）。
    单个文件可能包含多个逻辑章节（目录条目）。
    """
    id: str           # 内部 ID（如 'item_1'）
    href: str         # 文件名（如 'part01.html'）
    title: str        # 从文件推测的标题
    content: str      # 清理后的 HTML（图片路径已重写）
    text: str         # 纯文本，用于搜索/LLM
    order: int        # 线性阅读顺序


@dataclass
class TOCEntry:
    """表示导航侧边栏中的逻辑条目。"""
    title: str
    href: str         # 原始 href（如 'part01.html#chapter1'）
    file_href: str    # 仅文件名（如 'part01.html'）
    anchor: str       # 仅锚点（如 'chapter1'），无则为空
    children: List['TOCEntry'] = field(default_factory=list)


@dataclass
class BookMetadata:
    """书籍元数据"""
    title: str
    language: str
    authors: List[str] = field(default_factory=list)
    description: Optional[str] = None
    publisher: Optional[str] = None
    date: Optional[str] = None
    identifiers: List[str] = field(default_factory=list)
    subjects: List[str] = field(default_factory=list)


@dataclass
class Book:
    """主对象，用于序列化存储。"""
    metadata: BookMetadata
    spine: List[ChapterContent]  # 实际内容（线性文件列表）
    toc: List[TOCEntry]          # 导航树
    images: Dict[str, str]       # 映射：原始路径 -> 本地路径

    # 元信息
    source_file: str
    processed_at: str
    version: str = "3.0"
    cover_image: str = ""

    def to_dict(self) -> dict:
        """转换为可 JSON 序列化的字典。"""
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> 'Book':
        """从字典重建 Book 对象。"""
        book = cls(
            metadata=BookMetadata(**data.get('metadata', {})),
            spine=[ChapterContent(**ch) for ch in data.get('spine', [])],
            toc=[cls._toc_from_dict(t) for t in data.get('toc', [])],
            images=data.get('images') if data.get('images') is not None else {},
            source_file=data.get('source_file', ''),
            processed_at=data.get('processed_at', ''),
            version=data.get('version', '3.0'),
            cover_image=data.get('cover_image', '')
        )
        # dataclass 不会校验字段类型。异常数据必须在进入缓存前被识别，
        # 否则单本书的字数统计、图片映射或目录匹配会使整个书架失效。
        for chapter in book.spine:
            if chapter.text is None:
                chapter.text = ""
            if not all(isinstance(value, str) for value in (chapter.href, chapter.content, chapter.text)):
                raise ValueError("章节路径、正文或纯文本格式错误")
        if (not isinstance(book.images, dict)
                or not all(isinstance(path, str) for path in book.images.values())):
            raise ValueError("插图映射格式错误")
        return book

    @staticmethod
    def _toc_from_dict(data: dict) -> TOCEntry:
        """递归重建 TOCEntry。"""
        if not all(isinstance(data[key], (str, type(None))) for key in ('title', 'href', 'file_href', 'anchor')):
            raise ValueError("目录项格式错误")
        return TOCEntry(
            title=data['title'] or '',
            href=data['href'] or '',
            file_href=data['file_href'] or '',
            anchor=data['anchor'] or '',
            children=[Book._toc_from_dict(c) for c in data.get('children', [])]
        )


# --- 工具函数 ---

def clean_html_content(soup: BeautifulSoup) -> BeautifulSoup:
    """清理 HTML 内容，移除危险和无用的标签。"""
    # 移除危险/无用标签
    for tag in soup(['script', 'style', 'iframe', 'video', 'nav', 'form', 'button']):
        tag.decompose()

    # 移除 HTML 注释
    for comment in soup.find_all(string=lambda text: isinstance(text, Comment)):
        comment.extract()

    # 移除 input 标签
    for tag in soup.find_all('input'):
        tag.decompose()

    return soup


def extract_plain_text(soup: BeautifulSoup) -> str:
    """提取纯文本，用于 LLM/搜索。"""
    text = soup.get_text(separator=' ')
    # 合并空白字符
    return ' '.join(text.split())


def _href_path(path: str) -> str:
    """已解码的文档路径用作链接时，转义会改变链接含义的字符。"""
    return path.replace("%", "%25").replace("#", "%23").replace("?", "%3F")


def parse_toc_recursive(toc_list, depth=0, *, base_path="", anchor_file="") -> List[TOCEntry]:
    """递归解析 ebooklib 的目录结构。"""
    result = []
    # 空 NCX 的 navMap 会被 EbookLib 读成单个空 Link。
    if isinstance(toc_list, (epub.Link, epub.Section)):
        toc_list = [toc_list]
    for item in toc_list or []:
        section, children = item if isinstance(item, tuple) else (item, [])
        if not isinstance(section, (epub.Link, epub.Section)):
            continue
        href = section.href or ""
        nested = parse_toc_recursive(children, depth + 1, base_path=base_path,
                                     anchor_file=anchor_file) if children else []
        # 侧栏只能跳转书内章节，外部链接仍保留在原目录页正文中。
        if re.match(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//)", href):
            href = ""
        if href.startswith(("#", "?")) and anchor_file:
            href = anchor_file + href
        if not href and not nested:
            continue
        file_href, _, anchor = href.partition('#')
        if base_path and file_href and not file_href.startswith("/"):
            file_href = posixpath.normpath(posixpath.join(base_path, file_href))
            href = file_href + ("#" + anchor if anchor else "")
        result.append(TOCEntry(title=section.title or "", href=href, file_href=file_href,
                               anchor=anchor, children=nested))
    return result


def _is_html_document(item) -> bool:
    # EbookLib 默认只将严格的 application/xhtml+xml 视为 ITEM_DOCUMENT。
    media = (item.media_type or "").partition(";")[0].strip().lower()
    return item.get_type() == ebooklib.ITEM_DOCUMENT or media in {"text/html", "application/xhtml+xml"}


def get_fallback_toc(book_obj, *, items_by_id=None) -> List[TOCEntry]:
    """如果目录缺失，从 Spine 构建简单目录。"""
    toc = []
    for item_id, _linear in book_obj.spine:
        item = items_by_id.get(item_id) if items_by_id is not None else book_obj.get_item_with_id(item_id)
        if item is not None and _is_html_document(item):
            name = item.get_name()
            # 尝试从文件名推测标题
            title = item.get_name().replace('.html', '').replace('.xhtml', '').replace('_', ' ').title()
            href = _href_path(name)
            toc.append(TOCEntry(title=title, href=href, file_href=href, anchor=""))
    return toc


def extract_metadata_robust(book_obj) -> BookMetadata:
    """健壮地提取元数据，同时处理单值和列表值。"""
    def get_list(key):
        data = book_obj.get_metadata('DC', key)
        return [value for value, _ in data if value and value.strip()]

    def get_one(key):
        values = get_list(key)
        return values[0] if values else None

    return BookMetadata(
        title=get_one('title') or "未命名",
        language=get_one('language') or "en",
        authors=get_list('creator'),
        description=get_one('description'),
        publisher=get_one('publisher'),
        date=get_one('date'),
        identifiers=get_list('identifier'),
        subjects=get_list('subject')
    )


# --- 主转换逻辑 ---

@contextmanager
def _swap_output_dir(staging: str, output_dir: str) -> Iterator[None]:
    """在旧目录仍可恢复时完成关联文件的发布。"""
    # 成品目录名可能已经接近文件系统的单段长度上限。
    backup = os.path.join(os.path.dirname(output_dir), ".reader3-old-" + uuid.uuid4().hex)
    replaced = False
    if os.path.exists(output_dir):
        if (not os.path.isdir(output_dir) or os.path.islink(output_dir)
                or (os.listdir(output_dir) and not os.path.isfile(os.path.join(output_dir, "book.json")))):
            raise ValueError(f"输出位置包含其他文件，无法替换: {output_dir}")
        os.rename(output_dir, backup)
        replaced = True
    try:
        os.rename(staging, output_dir)
        try:
            yield
        except BaseException:
            os.rename(output_dir, staging)
            raise
    except BaseException:
        if replaced and os.path.isdir(backup) and not os.path.exists(output_dir):
            os.rename(backup, output_dir)
        raise
    if os.path.isdir(backup):
        shutil.rmtree(backup, ignore_errors=True)


def _unique_image_filename(original_fname: str, seq: int, used: set) -> str:
    # 分开清理，避免纯符号文件名丢失图片扩展名。Windows 保留设备名即使带扩展名也不能用。
    stem, ext = posixpath.splitext(original_fname)
    stem = "".join(c for c in stem if c.isalnum() or c in "._-").strip(".")
    ext = "".join(c for c in ext if c.isalnum() or c == ".").rstrip(".")[:16]
    if (not stem or len(stem.encode("utf-8")) > 200
            or re.fullmatch(r"CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³]", stem.partition(".")[0], re.I)):
        stem = f"image_{seq}"
    candidate = stem + ext
    n = 2
    while not candidate or candidate.lower() in used:
        candidate = f"{stem}_{n}{ext}"
        n += 1
    used.add(candidate.lower())
    return candidate


def _norm_epub_path(path: str) -> str:
    """处理原始 URL。先拆分片段与查询，再解码文件名内的 %23 和 %3F。"""
    path = str(path or "").strip().split("#", 1)[0].split("?", 1)[0]
    text = unquote(path).replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    return text


def _collapse_epub_path(path: str) -> str:
    """整理已解码的书内路径，保留文件名中的 #、? 和 %。"""
    parts = []
    for part in (path or "").replace("\\", "/").split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            if parts:
                parts.pop()
            continue
        parts.append(part)
    return "/".join(parts)


def _resolve_epub_href(base_href: str, src: str) -> str:
    """按章节文件位置解析相对链接，得到书内路径。"""
    target = _norm_epub_path(src)
    if not target or target.startswith(("http://", "https://", "data:", "mailto:")):
        return ""
    if target.startswith("/"):
        normalized = posixpath.normpath(target.lstrip("/"))
    else:
        base = _collapse_epub_path(base_href)
        parent = base.rsplit("/", 1)[0] if "/" in base else ""
        joined = posixpath.join(parent, target) if parent else target
        normalized = posixpath.normpath(joined)
    if not normalized or normalized == "." or normalized.startswith("../"):
        return ""
    return normalized


def _lookup_image(image_map: Dict[str, str], chapter_href: str, src: str) -> str:
    # 外部资源不能按文件名兜底匹配到书内的同名插图。
    if re.match(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//)", src.strip()):
        return ""
    resolved = _resolve_epub_href(chapter_href, src)
    if resolved and image_map.get(resolved):
        return image_map[resolved]
    raw = _norm_epub_path(src)
    if raw and image_map.get(raw):
        return image_map[raw]
    name = posixpath.basename(resolved or raw)
    mapped = image_map.get(name) if name else None
    return mapped or ""


def _iter_toc(entries: List[TOCEntry]):
    for entry in entries or []:
        yield entry
        yield from _iter_toc(entry.children)


class _SpineIndex:
    """遍历目录前只整理一次正文路径，同名文件只在后缀唯一时匹配。"""
    def __init__(self, hrefs):
        self.by_path = {}
        self.by_name = {}
        for i, href in enumerate(hrefs):
            path = _collapse_epub_path(href)
            if path:
                self.by_path.setdefault(path, i)
                self.by_name.setdefault(posixpath.basename(path), []).append((path, i))

    def find(self, href: str) -> Optional[int]:
        if re.match(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|//)", (href or "").strip()):
            return None
        target = _collapse_epub_path(_norm_epub_path(href))
        if target in self.by_path:
            return self.by_path[target]
        candidates = self.by_name.get(posixpath.basename(target), [])
        if len(candidates) == 1:
            return candidates[0][1]
        matches = [i for path, i in candidates
                   if path.endswith("/" + target) or target.endswith("/" + path)]
        return matches[0] if len(matches) == 1 else None


def spine_index_for_href(href: str, hrefs: List[str]) -> Optional[int]:
    """用完整路径、路径后缀或唯一文件名匹配章节。同名文件不止一个时不猜测。"""
    return _SpineIndex(hrefs).find(href)


def apply_toc_titles(chapters: List[ChapterContent], toc: List[TOCEntry]) -> None:
    """用目录标题替换「第 N 节」占位名。同一文件只取最先出现的目录项。"""
    index = _SpineIndex(chapter.href for chapter in chapters)
    for entry in _iter_toc(toc):
        title = (entry.title or "").strip()
        if not title:
            continue
        idx = index.find(entry.file_href or entry.href)
        if idx is None:
            continue
        current = chapters[idx].title or ""
        if current == f"第 {chapters[idx].order + 1} 节":
            chapters[idx].title = title


def chapter_title_from_toc(book: Book, chapter_index: int) -> str:
    """已导入的书也能从目录取出章节名，不必重新解析。"""
    if book is None or chapter_index < 0 or chapter_index >= len(book.spine):
        return ""
    index = _SpineIndex(chapter.href for chapter in book.spine)
    for entry in _iter_toc(book.toc):
        title = (entry.title or "").strip()
        if not title:
            continue
        if index.find(entry.file_href or entry.href) == chapter_index:
            return title
    return book.spine[chapter_index].title or ""


def source_digest(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as src:
        for chunk in iter(lambda: src.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def cli_source_key(path: str) -> str:
    """区分同名原件和同主干不同格式的转换来源，索引不保存用户的绝对路径。"""
    return hashlib.sha256(os.fsencode(norm_path(path))).hexdigest()


class OutputConflictError(ValueError):
    """固定名称的输出目录归属不明，不能安全更新。"""


def _check_cli_output(folder: Path, source_name: str, key: str, digest: str) -> Optional[str]:
    """核对目录归属。直接重读本程序生成的 EPUB 时返回原件标记。"""
    if not os.path.lexists(folder):
        return
    if folder.is_symlink() or not folder.is_dir() or folder.resolve() != folder.parent.resolve() / folder.name:
        raise OutputConflictError(f"输出位置已被占用，无法替换: {folder}")
    if not any(folder.iterdir()):
        return
    try:
        index_path = folder / "index.json"
        index = read_book_index(index_path) if index_path.exists() else {}
        with (folder / "book.json").open(encoding="utf-8") as src:
            previous = Book.from_dict(json.load(src))
    except (OSError, ValueError, TypeError, AttributeError, KeyError) as exc:
        raise OutputConflictError(f"原书或索引无法读取，已保留输出目录: {folder}") from exc
    names = [name for name in (index.get("source_file"), previous.source_file) if name]
    if not previous.spine or not names or any(
        not isinstance(name, str) or os.path.normcase(os.path.basename(name)) != os.path.normcase(source_name)
        for name in names
    ):
        raise OutputConflictError("已有输出目录来源不同或无法确认，请更换文件名后再导入")
    owner = index.get("cli_source_key", key)
    if owner == key:
        return None
    if (isinstance(owner, str) and owner and source_name.lower().endswith(".converted.epub")
            and index.get("converted_file_key") == key and index.get("source_sha256") == digest):
        return owner
    raise OutputConflictError("已有输出目录来自其他路径，请更换文件名后再导入")


def process_epub(epub_path: str, output_dir: str, *, source_file: Optional[str] = None,
                 source_sha256: Optional[str] = None, cli_source: Optional[str] = None) -> Book:
    """处理 EPUB 文件，返回解析后的 Book 对象。"""
    with publish_epub(epub_path, output_dir, source_file=source_file,
                      source_sha256=source_sha256, cli_source=cli_source) as book:
        return book


@contextmanager
def publish_epub(epub_path: str, output_dir: str, *, source_file: Optional[str] = None,
                 source_sha256: Optional[str] = None, cli_source: Optional[str] = None) -> Iterator[Book]:
    """解析在锁外完成。CLI 可在提交目录的同一临界区中原子替换转换产物。"""
    original = file_version(epub_path)
    output_dir = os.path.abspath(output_dir)
    parent = os.path.dirname(output_dir)
    os.makedirs(parent, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=parent, prefix=".reader3-") as work:
        staging = os.path.join(work, "book")
        book = _extract_epub(epub_path, staging)
        if source_file:
            book.source_file = os.path.basename(source_file)
        digest = source_sha256 or source_digest(epub_path)
        save_to_json(book, staging, source_sha256=digest)
        with file_lock(os.path.join(parent, ".reader3-import")):
            if file_version(epub_path) != original:
                raise ValueError("导入期间原文件发生变化，请待文件保存完成后重试")
            if cli_source:
                key = cli_source_key(cli_source)
                owner = _check_cli_output(Path(output_dir), book.source_file, key, digest)
                index_path = Path(staging) / "index.json"
                index = read_book_index(index_path)
                # 原件换版沿用既有进度。旧版没有独立标识的书仍使用原目录键。
                old_index = Path(output_dir) / "index.json"
                if (Path(output_dir) / "book.json").is_file():
                    previous = read_book_index(old_index) if old_index.is_file() else {}
                    if previous.get("progress_id"):
                        index["progress_id"] = previous["progress_id"]
                    else:
                        index.pop("progress_id", None)
                index["cli_source_key"] = owner or key
                if owner:
                    index["converted_file_key"] = key
                elif source_file:
                    target = os.path.join(os.path.dirname(cli_source), book.source_file)
                    index["converted_file_key"] = cli_source_key(target)
                with index_path.open("w", encoding="utf-8") as dst:
                    json.dump(index, dst, ensure_ascii=False)
            with _swap_output_dir(staging, output_dir):
                yield book


def _normalize_xhtml_encoding(data: bytes) -> bytes:
    """处理 UTF-16 文档，避免无 BOM 的标签被按含 NUL 的 UTF-8 文本读取。"""
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        encoding = "utf-16"
    elif re.match(rb"(?:[ \t\r\n]\0)*<\0", data):
        encoding = "utf-16-le"
    elif re.match(rb"(?:\0[ \t\r\n])*\0<", data):
        encoding = "utf-16-be"
    else:
        return data
    return data.decode(encoding, errors="replace").encode("utf-8")


class _BookReader(epub.EpubReader):
    """兼容不同导出器的清单和目录格式，文件读取仍由 EbookLib 负责。"""
    toc_base = ""
    anchor_file = ""
    ncx_item = None

    def _load_manifest(self):
        charsets = {}
        nav_names = {}
        self.cover_id = None
        for row in self.container.iter("{*}item"):
            media, _, parameters = row.get("media-type", "").partition(";")
            media = media.strip().lower()
            props = row.get("properties", "").split()
            if "cover-image" in props and media.startswith("image/"):
                # EbookLib 只为部分图片格式创建 EpubCover，WebP 等封面仍以清单为准。
                self.cover_id = row.get("id")
            if media not in ("text/html", "application/xhtml+xml"):
                continue
            # EbookLib 严格匹配媒体类型，且会把标记为 cover 的 XHTML 重命名为 cover.xhtml，
            # 导致原清单 ID 无法在 spine 中找到。保留原文件名、ID 和正文。
            row.set("media-type", "application/xhtml+xml")
            if "cover" in props:
                row.set("properties", " ".join(p for p in props if p != "cover"))
            if "nav" in props:
                # EbookLib 0.20 读取 nav 时直接用原始 href 查 ZIP，创建对象时却会解码。
                # ZIP 中空格和字面量 %20 可以同时存在，文件读取和路径匹配应共用一次解码的结果。
                name = unquote(row.get("href"))
                nav_names[row.get("id")] = name
                row.set("href", name)
            match = re.search(r"""(?:^|;)\s*charset\s*=\s*["']?([\w.-]+)""", parameters, re.I)
            if match:
                charsets[row.get("id")] = match[1]
        super()._load_manifest()
        # 清单可引用 OPF 上级目录中的文件。此时统一改用 ZIP 根目录作基准，
        # 否则 ../Text/a.xhtml 与 Text/a.xhtml 在消除 .. 后会指向同一章。
        use_archive_root = self.opf_dir and any(
            posixpath.normpath(nav_names.get(item.id, item.get_name())).startswith("../")
            for item in self.book.get_items()
        )
        for item in self.book.get_items():
            if item.id in nav_names:
                item.file_name = nav_names[item.id]
            if use_archive_root:
                item.file_name = posixpath.normpath(posixpath.join(self.opf_dir, item.get_name()))
            charset = charsets.get(item.id)
            if charset:
                try:
                    item.content = item.content.decode(charset).encode("utf-8")
                except (LookupError, UnicodeError):
                    # 未知或错误的编码声明，交由原来的 HTML 解析流程识别。
                    pass

        if use_archive_root:
            self.opf_dir = ""  # _load_spine 再次读取 NCX 时不再拼接 OPF 目录。

    def _load_spine(self):
        spine = self.container.find("{*}spine")
        if spine is None:
            raise ValueError("EPUB 缺少阅读顺序")
        # EbookLib 默认每次查 ID 都线性遍历清单。验证、标题定位和读正文复用同一张表。
        self.items_by_id = {}
        for item in self.book.get_items():
            self.items_by_id.setdefault(item.id, item)
        for ref in spine.findall("{*}itemref"):
            if ref.get("linear") != "no" and ref.get("idref") not in self.items_by_id:
                raise ValueError(f"阅读顺序引用了清单中不存在的章节: {ref.get('idref')}")
        if spine.get("toc"):
            self.ncx_item = self.items_by_id.get(spine.get("toc"))
            if self.ncx_item is None:
                # 部分导出器保留了 toc 属性，但 manifest 中并无对应项。
                del spine.attrib["toc"]
        super()._load_spine()

    def _parse_nav(self, data, base_path, navtype="toc"):
        if navtype == "toc":
            # 先保留相对链接，再与 NCX 一样统一解析。提前拼目录会把 #锚点和外部 URL 当成本地文件。
            nav = next(item for item in self.book.get_items() if isinstance(item, epub.EpubNav))
            self.toc_base = _href_path(base_path)
            self.anchor_file = _href_path(posixpath.basename(nav.get_name()))
            base_path = ""
        try:
            super()._parse_nav(_normalize_xhtml_encoding(data), base_path, navtype)
        except (AttributeError, IndexError, epub.etree.LxmlError):
            # 只有 landmarks、缺少 ol 等残缺导航不能阻止从 spine 构造备用目录。
            if navtype == "toc":
                self.book.toc = []

    def _parse_ncx(self, data):
        try:
            super()._parse_ncx(data)
        except (AttributeError, IndexError, epub.etree.LxmlError):
            self.book.toc = []
            return
        self.toc_base = _href_path(posixpath.dirname(self.ncx_item.get_name()))
        self.anchor_file = ""

    def readable_toc(self):
        """仅在目录完全无法定位正文时，依次回退到 NCX 和物理章节列表。"""
        chapters = _SpineIndex(item.get_name() for uid, _ in self.book.spine
                               if (item := self.items_by_id.get(uid)) and _is_html_document(item))

        def resolve():
            toc = parse_toc_recursive(self.book.toc, base_path=self.toc_base, anchor_file=self.anchor_file)
            return toc if any(chapters.find(entry.href) is not None for entry in _iter_toc(toc)) else []

        entries = resolve()
        if not entries and self.anchor_file and isinstance(self.ncx_item, epub.EpubNcx):
            self._parse_ncx(self.ncx_item.content)
            entries = resolve()
        return entries or get_fallback_toc(self.book, items_by_id=self.items_by_id)


def _extract_epub(epub_path: str, staging: str) -> Book:
    # 1. 加载书籍
    print(f"正在加载 {epub_path}...")
    reader = _BookReader(epub_path)
    try:
        book = reader.load()
        reader.process()
    finally:
        # EbookLib 仅在正常返回时关闭压缩包。异常路径也要释放 Windows 文件句柄。
        if reader.zf is not None:
            reader.zf.close()

    # 2. 提取元数据
    metadata = extract_metadata_robust(book)

    # 3. 先写入临时目录，成功后再替换已有成品
    images_dir = os.path.join(staging, 'images')
    os.makedirs(images_dir, exist_ok=True)

    # 4. 提取图片并构建映射
    print("正在提取图片...")
    image_map = {}  # 键：内部路径，值：本地相对路径
    basename_map = {}
    used_names = set()
    cover_image = ""
    # EPUB 3 清单优先，兼容 EPUB 2 通过元数据指定的封面 ID。
    cover_id = reader.cover_id or next((attrs.get('content') for _, attrs in book.get_metadata('OPF', 'meta')
                                       if attrs.get('name') == 'cover'), None)

    for seq, item in enumerate(book.get_items()):
        item_type = item.get_type()
        if (item_type in (ebooklib.ITEM_IMAGE, ebooklib.ITEM_COVER)
                or (item.media_type or "").strip().lower().startswith("image/")):
            # 规范化文件名
            internal = _collapse_epub_path(item.get_name())
            original_fname = posixpath.basename(internal)
            safe_fname = _unique_image_filename(original_fname, seq, used_names)
            if item_type == ebooklib.ITEM_COVER or (not cover_image and cover_id and item.id == cover_id):
                cover_image = safe_fname

            # 保存到磁盘
            local_path = os.path.join(images_dir, safe_fname)
            with open(local_path, 'wb') as f:
                f.write(item.get_content())

            # 映射键使用完整内部路径；仅文件名只在全书唯一时保留
            rel_path = f"images/{safe_fname}"
            if internal:
                image_map[internal] = rel_path
            if original_fname not in basename_map:
                basename_map[original_fname] = rel_path
            elif basename_map[original_fname] != rel_path:
                basename_map[original_fname] = None
    for name, rel_path in basename_map.items():
        if rel_path:
            image_map.setdefault(name, rel_path)

    # 5. 处理目录
    print("正在解析目录...")
    toc_structure = reader.readable_toc()

    # 6. 处理内容（基于 Spine 以保持 HTML 有效性）
    print("正在处理章节...")
    spine_chapters = []

    # 按 spine（线性阅读顺序）遍历
    for item_id, _linear in book.spine:
        item = reader.items_by_id.get(item_id)

        if not item:
            continue

        if _is_html_document(item):
            # EpubHtml.get_content() 重建 XHTML 时只复制子元素，丢失 body 开头的文本。
            soup = BeautifulSoup(_normalize_xhtml_encoding(item.content), 'html.parser', from_encoding='utf-8')

            # A. 修复图片路径
            chapter_href = item.get_name()
            for image_tag in soup.find_all(['img', 'image']):
                attrs = ('src',) if image_tag.name == 'img' else ('xlink:href', 'href')
                for attr in attrs:
                    src = image_tag.get(attr, '')
                    if not src:
                        continue
                    mapped = _lookup_image(image_map, chapter_href, src)
                    if mapped:
                        # SVG 可在同一文件中通过片段标识选择不同的图。
                        _, delimiter, fragment = src.partition('#')
                        image_tag[attr] = mapped + delimiter + fragment

            # B. 清理 HTML
            if isinstance(item, epub.EpubNav):
                # 在阅读顺序内的目录页应保留文字和章节链接。
                for nav in soup.find_all('nav'):
                    nav.unwrap()
            soup = clean_html_content(soup)

            # C. 只提取正文。整体序列化，避免把文本中的 &lt; 等重新解释成标签。
            body = soup.find('body')
            if body is None:
                # 旧 HTML 可省略 </head> 和 <body>，移除元信息时保留截在 head 内的正文。
                body = soup.find('html') or soup
                for head in body.find_all('head', recursive=False):
                    head.unwrap()
                for tag in body.find_all(['title', 'meta', 'link', 'base'], recursive=False):
                    tag.decompose()
            final_html = body.decode_contents()

            # D. 创建章节对象
            order = len(spine_chapters)
            chapter = ChapterContent(
                id=item_id,
                href=item.get_name(),  # 重要：用于关联目录和内容
                title=f"第 {order+1} 节",  # 备用标题，真实标题来自目录
                content=final_html,
                text=extract_plain_text(body),
                order=order
            )
            spine_chapters.append(chapter)

    if not spine_chapters:
        raise ValueError("EPUB 阅读顺序中没有可读章节")

    # 7. 最终组装
    final_book = Book(
        metadata=metadata,
        spine=spine_chapters,
        toc=toc_structure,
        images=image_map,
        cover_image=cover_image,
        source_file=os.path.basename(epub_path),
        processed_at=datetime.now().isoformat()
    )
    apply_toc_titles(final_book.spine, final_book.toc)

    return final_book


def save_to_json(book: Book, output_dir: str, *, source_sha256: Optional[str] = None):
    """将书籍数据保存为 JSON（比 pickle 更安全）。"""
    json_path = os.path.join(output_dir, 'book.json')
    with open(json_path, 'w', encoding='utf-8') as f:
        json.dump(book.to_dict(), f, ensure_ascii=False)
    print(f"已保存结构化数据到 {json_path}")

    # 同时保存轻量级元数据索引，用于快速列出书库
    index_path = os.path.join(output_dir, 'index.json')
    index_data = {
        'title': book.metadata.title,
        'authors': book.metadata.authors,
        'chapters': len(book.spine),
        'processed_at': book.processed_at,
        'source_file': os.path.basename(book.source_file or ''),
        'parser_revision': PARSER_REVISION,
        'progress_id': uuid.uuid4().hex,
    }
    if source_sha256:
        index_data['source_sha256'] = source_sha256
    if book.cover_image:
        index_data['cover_image'] = book.cover_image
    with open(index_path, 'w', encoding='utf-8') as f:
        json.dump(index_data, f, ensure_ascii=False)
    print(f"已保存索引到 {index_path}")


# --- 命令行入口 ---

if __name__ == "__main__":

    import sys
    if len(sys.argv) < 2:
        print("用法: python reader3.py <文件.epub>")
        sys.exit(1)

    epub_file = sys.argv[1]
    if not os.path.exists(epub_file):
        print("文件不存在。")
        sys.exit(1)
    out_dir = os.path.splitext(epub_file)[0] + "_data"

    book_obj = process_epub(epub_file, out_dir, cli_source=epub_file)
    print("\n--- 处理摘要 ---")
    print(f"书名: {book_obj.metadata.title}")
    print(f"作者: {', '.join(book_obj.metadata.authors)}")
    print(f"物理文件数 (Spine): {len(book_obj.spine)}")
    print(f"目录根条目数: {len(book_obj.toc)}")
    print(f"已提取图片数: {len(book_obj.images)}")
