#!/usr/bin/env python3
"""
Reader3 一键启动脚本
- 处理 EPUB 文件
- 维护书籍索引
- 启动阅读服务器
"""

import os
import sys
import subprocess
import tempfile
from pathlib import Path

from book_index_utils import add_book_to_index as shared_add_book_to_index
from book_index_utils import clean_path, file_lock, file_version, fit_import_stem, read_book_index
from book_index_utils import load_books_index as shared_load_books_index
from book_index_utils import save_books_index as shared_save_books_index
from reader3 import process_epub as core_process_epub
from reader3 import _extract_epub, cli_source_key, publish_epub, source_digest

# 书籍索引文件
BOOKS_INDEX_FILE = "books_index.json"
SCRIPT_DIR = Path(__file__).parent.resolve()
CONVERTIBLE_EXTS = (".azw3", ".mobi", ".pdf", ".txt")


def load_books_index() -> list:
    return shared_load_books_index(SCRIPT_DIR / BOOKS_INDEX_FILE)


def save_books_index(books: list):
    shared_save_books_index(SCRIPT_DIR / BOOKS_INDEX_FILE, books)


def add_book_to_index(book_id: str, directory: str, title: str = ""):
    shared_add_book_to_index(SCRIPT_DIR / BOOKS_INDEX_FILE, book_id, directory, title,
                             dedupe_by_directory=True)


def process_epub(epub_path: str) -> bool:
    """处理 EPUB 文件"""
    epub_path = clean_path(epub_path)
    
    if not os.path.exists(epub_path):
        print(f"❌ 文件不存在: {epub_path}")
        return False
    
    if not epub_path.lower().endswith('.epub'):
        print(f"❌ 不是 EPUB 文件: {epub_path}")
        return False
    
    print(f"\n📖 正在处理: {epub_path}")
    
    # 获取输出目录名
    epub_name = os.path.splitext(os.path.basename(epub_path))[0]
    output_dir = SCRIPT_DIR / f"{epub_name}_data"
    try:
        core_process_epub(epub_path, str(output_dir), cli_source=epub_path)
    except Exception as e:
        print(f"❌ 处理 EPUB 时出错: {e}")
        return False
    
    return _register_publication(output_dir, epub_name)


def _register_publication(output_dir: Path, epub_name: str) -> bool:
    # 发布后书籍可能已被删除或替换。与服务端同序加锁，再登记磁盘上的版本。
    try:
        with file_lock(SCRIPT_DIR / BOOKS_INDEX_FILE), file_lock(SCRIPT_DIR / ".reader3-import"):
            if not (output_dir / "book.json").is_file():
                print(f"❌ 书籍已被移动或删除，未加入书架: {output_dir}")
                return False
            index = read_book_index(output_dir / "index.json")
            title = index["title"] or epub_name
            add_book_to_index(output_dir.name, str(SCRIPT_DIR), title)
    except (ValueError, OSError) as e:
        print(f"❌ 书籍已保存到 {output_dir}，更新书籍索引失败: {e}")
        return False
    print(f"✅ 已添加到书籍索引: {title}")
    
    return True


def _conversion_target(src: Path) -> Path:
    """优先复用归属明确的产物。旧文件来源不明时保留原件扩展名来区分。"""
    available = None
    key = cli_source_key(str(src))
    for stem in (src.stem, src.name):
        target = src.with_name(fit_import_stem(stem) + ".converted.epub")
        folder = SCRIPT_DIR / (target.stem + "_data")
        if target.is_symlink() or folder.is_symlink():
            continue
        if not folder.exists() or (folder.is_dir() and not any(folder.iterdir())):
            if not target.exists() and available is None:
                available = target
            continue
        if not (folder / "book.json").is_file():
            continue
        try:
            index = read_book_index(folder / "index.json")
        except (ValueError, OSError):
            continue
        previous = index.get("source_file")
        if not isinstance(previous, str) or os.path.normcase(os.path.basename(previous)) != os.path.normcase(target.name):
            continue
        if "cli_source_key" in index:
            if index["cli_source_key"] != key:
                continue
            if not target.exists():
                return target
        elif any(src.with_suffix(ext) != src and src.with_suffix(ext).exists() for ext in CONVERTIBLE_EXTS):
            # 旧版没有原件标记，同名的不同格式不能推断归属。
            continue
        if target.is_file() and index.get("source_sha256") == source_digest(str(target)):
            return target
    if available is None:
        raise ValueError("已有转换文件或输出目录来源不明，请更换原件文件名后再导入")
    return available


def convert_to_epub(src_path: str, *, publish: bool = False) -> str:
    """
    将 azw3/mobi/pdf/txt 等格式转换为 epub，依赖 Calibre 的 ebook-convert。
    返回生成的 epub 路径，失败则返回空字符串。publish 同时发布阅读器目录。
    """
    src_path = clean_path(src_path)
    src = Path(src_path)
    if not src.exists():
        print(f"❌ 文件不存在: {src_path}")
        return ""

    print(f"🔄 正在转换为 EPUB: {src}")
    try:
        original = file_version(src)
        # 输出先写入空目录，转换失败时保留上一次的文件，也不会误把它当本次的结果。
        with tempfile.TemporaryDirectory(dir=src.parent, prefix=".reader3-convert-") as work:
            pending = Path(work) / "book.epub"
            cmd = ["ebook-convert", str(src), str(pending)]
            try:
                result = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
            except FileNotFoundError:
                print("❌ 未找到 ebook-convert，请安装 Calibre 或将其加入环境变量。")
                return ""
            if result.stdout:
                print(result.stdout)
            if result.stderr:
                print(result.stderr)
            if result.returncode != 0:
                print(f"❌ 转换失败，返回码: {result.returncode}")
                return ""
            if not pending.is_file():
                print("❌ 转换后未找到 EPUB 文件")
                return ""
            with file_lock(SCRIPT_DIR / ".reader3-import"):
                target = _conversion_target(src)
                before = file_version(target) if target.exists() else None

            def commit():
                if file_version(src) != original:
                    raise ValueError("转换期间原文件发生变化，请待文件保存完成后重试")
                current = file_version(target) if os.path.lexists(target) else None
                if before != current:
                    raise ValueError("转换期间目标文件发生变化，已保留原文件")
                os.replace(pending, target)

            if publish:
                folder = SCRIPT_DIR / (target.stem + "_data")
                with publish_epub(str(pending), str(folder), source_file=target.name, cli_source=src_path):
                    commit()
            else:
                # Calibre 返回成功也可能只写了容器，单独转换时也要验证正文。
                _extract_epub(str(pending), str(Path(work) / "check"))
                with file_lock(SCRIPT_DIR / ".reader3-import"):
                    commit()
        print(f"✅ 转换完成: {target}")
        return str(target)
    except Exception as e:
        print(f"❌ 转换时出错: {e}")
    return ""


def process_book_file(file_path: str) -> bool:
    """
    统一入口：支持 epub、azw3、mobi、pdf、txt。
    非 epub 将尝试通过 ebook-convert 转 epub，再走现有流程。
    """
    file_path = clean_path(file_path)
    if not os.path.exists(file_path):
        print(f"❌ 文件不存在: {file_path}")
        return False

    lower = file_path.lower()
    if lower.endswith(".epub"):
        return process_epub(file_path)

    if lower.endswith(CONVERTIBLE_EXTS):
        converted = convert_to_epub(file_path, publish=True)
        if not converted:
            return False
        epub_name = Path(converted).stem
        return _register_publication(SCRIPT_DIR / f"{epub_name}_data", epub_name)

    print(f"❌ 不支持的格式: {file_path}")
    print("目前支持：epub/azw3/mobi/pdf/txt（非 epub 需依赖 Calibre ebook-convert）")
    return False


def list_books():
    """列出所有已处理的书籍"""
    try:
        books = load_books_index()
    except (ValueError, OSError) as e:
        print(f"❌ 无法读取书籍索引: {e}")
        return
    
    if not books:
        print("\n📚 书库为空，请先处理一些 EPUB 文件")
        return
    
    print("\n📚 已处理的书籍:")
    print("-" * 50)
    for i, book in enumerate(books, 1):
        title = book.get("title", book.get("id", "未知"))
        directory = book.get("directory", ".")
        print(f"  {i}. {title}")
        print(f"     📁 {directory}/{book.get('id', '')}")
    print("-" * 50)


def start_server():
    """启动服务器"""
    print("\n🚀 正在启动阅读服务器...")
    print("=" * 50)
    
    # 使用 subprocess 启动服务器
    os.chdir(SCRIPT_DIR)
    subprocess.run([sys.executable, str(SCRIPT_DIR / "server.py")])


def main():
    print("=" * 50)
    print("  📚 Reader3 - EPUB 阅读器")
    print("=" * 50)
    
    # 检查命令行参数
    if len(sys.argv) > 1:
        # 处理命令行传入的文件
        for arg in sys.argv[1:]:
            if arg == "--server":
                start_server()
                return
            elif arg == "--list":
                list_books()
                return
            else:
                process_book_file(arg)
        
        # 处理完成后询问是否启动服务器
        print("\n")
        start = input("是否启动服务器？[Y/n]: ").strip().lower()
        if start != 'n':
            start_server()
        return
    
    # 交互模式
    while True:
        print("\n请选择操作:")
        print("  1. 处理新的书籍文件（epub/azw3/mobi/pdf/txt）")
        print("  2. 查看已处理的书籍")
        print("  3. 启动阅读服务器")
        print("  4. 退出")
        print()
        
        choice = input("请输入选项 (1-4): ").strip()
        
        if choice == "1":
            print("\n请输入书籍文件路径（可直接拖拽，支持 epub/azw3/mobi/pdf/txt）:")
            book_path = input("> ").strip()
            if book_path:
                process_book_file(book_path)
        
        elif choice == "2":
            list_books()
        
        elif choice == "3":
            start_server()
            break
        
        elif choice == "4":
            print("\n👋 再见!")
            break
        
        else:
            print("❌ 无效选项，请重新选择")


if __name__ == "__main__":
    main()

