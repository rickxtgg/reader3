import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import book_index_utils as library


def _write_entries(directory, worker):
    root = Path(directory)
    index = root / "shelf.json"
    (root / f"{worker}.ready").touch()
    deadline = time.monotonic() + 30
    while len(list(root.glob("*.ready"))) < 2:
        if time.monotonic() >= deadline:
            raise TimeoutError("另一个写入进程未就绪")
        time.sleep(0.02)

    read = library.load_books_index

    def delayed_read(path):
        entries = read(path)
        # 扩大读改写之间的竞争窗口，只有锁住整个更新才能保留双方的新增记录。
        time.sleep(0.1)
        return entries

    with patch.object(library, "load_books_index", delayed_read):
        for number in range(2):
            library.add_book_to_index(index, f"{worker}-{number}", directory,
                                      dedupe_by_directory=True)


class LibraryConcurrencyTests(unittest.TestCase):
    def test_two_processes_update_the_same_index(self):
        with tempfile.TemporaryDirectory() as directory:
            def run_writer(worker):
                return subprocess.run(
                    [sys.executable, "-c", "import sys; from tests.test_library_concurrency "
                     "import _write_entries; _write_entries(*sys.argv[1:])", directory, worker],
                    cwd=Path(__file__).resolve().parents[1], capture_output=True, timeout=90,
                )

            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(run_writer, ["left", "right"]))
            for result in results:
                self.assertEqual(result.returncode, 0, result.stderr)
            entries = library.load_books_index(Path(directory) / "shelf.json")
            self.assertCountEqual([item["id"] for item in entries],
                                  ["left-0", "left-1", "right-0", "right-1"])
