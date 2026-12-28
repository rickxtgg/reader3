import asyncio
import json
import os
import subprocess
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
from tests.support import load_test_server


class ConfigStateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "config.json"
        server = self.server
        patcher = patch.multiple(
            server, CONFIG_FILE=str(self.path), CONFIG=server._merge_config_defaults({}),
            BOOKS_INDEX_FILE=str(self.path.parent / "books_index.json"),
            READING_PROGRESS_SAVE_INTERVAL=0.0, _last_reading_progress_save=0.0,
            _pending_progress={}, _progress_timer=None, _config_version=None,
            IMPORT_JOBS_MAX=500, BOOK_CACHE_MAX=10, _book_cache=server.OrderedDict(),
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        server._current_config()
        server.READING_PROGRESS_SAVE_INTERVAL = 0.0

    def test_partial_config_gets_independent_nested_defaults(self):
        server = self.server
        config = server._merge_config_defaults({"tts": {"indextts": {"top_k": 5}}})
        config["tts"]["saved_refs"].append("test")
        config["book_directories"].append("extra")
        self.assertEqual(config["tts"]["indextts"]["top_k"], 5)
        self.assertIn("api_url", config["tts"]["indextts"])
        self.assertEqual(server.DEFAULT_CONFIG["tts"]["saved_refs"], [])
        self.assertEqual(server.DEFAULT_CONFIG["book_directories"], ["."])

    def test_legacy_engine_migration_keeps_other_voices_and_reading_progress(self):
        for engine in ("edge", "gptsovits", "indextts"):
            saved = {"tts": {"default_engine": engine, "edge": {"rate": "+5%"},
                             "mimo": {"api_key": "not-public"}, "gptsovits": {"speed_factor": 1.2}},
                     "reading_progress": {"book": {"chapter_index": 4}}}
            self.server.write_json_atomic(self.path, saved)
            config = self.server.load_config()
            self.assertEqual(config["tts"]["default_engine"], "mimo" if engine == "edge" else engine)
            self.assertEqual(config["tts"]["mimo"], {"voice": "mimo_default"})
            self.assertNotIn("edge", config["tts"])
            self.assertEqual(config["tts"]["gptsovits"]["speed_factor"], 1.2)
            self.assertEqual(config["reading_progress"], saved["reading_progress"])

    def test_load_recovers_valid_backup_and_preserves_unrecoverable_config(self):
        backup = self.path.with_suffix(".json.bak")
        backup.write_text('{"book_directories": ["keep"]}', encoding="utf-8")
        self.path.write_text("broken", encoding="utf-8")
        self.assertEqual(self.server.load_config()["book_directories"], ["keep"])
        self.assertEqual(json.loads(self.path.read_text("utf-8"))["book_directories"], ["keep"])
        backup.write_text("also broken", encoding="utf-8")
        self.path.write_text("broken", encoding="utf-8")
        with self.assertRaises(ValueError):
            self.server.load_config()
        self.assertEqual(self.path.read_text("utf-8"), "broken")

    def test_failed_immediate_save_preserves_pending_progress_for_retry(self):
        server = self.server
        with patch.object(server, "write_json_atomic", side_effect=OSError("full")):
            with self.assertRaises(OSError):
                server.set_reading_progress("book", 3, 2)
        self.assertTrue(server._pending_progress)
        self.assertEqual(server.load_config()["reading_progress"], {})
        server.flush_reading_progress()
        self.assertFalse(server._pending_progress)
        self.assertEqual(server.load_config()["reading_progress"]["book"]["chapter_index"], 3)

    def test_settings_and_progress_commit_concurrently(self):
        server = self.server
        gate = Barrier(2)

        def set_progress():
            gate.wait(timeout=10)
            server.set_reading_progress("book", 4, 1)

        def set_directories():
            gate.wait(timeout=10)
            server._save_config_changes({"book_directories": ["extra"]})

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(set_progress), pool.submit(set_directories)]
            for future in futures:
                future.result()
        config = server.load_config()
        self.assertEqual(config["book_directories"], ["extra"])
        self.assertEqual(config["reading_progress"]["book"]["chapter_index"], 4)

    def test_changing_to_immediate_save_commits_waiting_progress_in_the_same_write(self):
        server = self.server
        server._save_config_changes({"reading_progress_save_interval": 3600})
        server._last_reading_progress_save = time.time()
        with patch.object(server.threading, "Timer") as timer:
            server.set_reading_progress("waiting", 4, 3)
            self.assertNotIn("waiting", server.load_config()["reading_progress"])
            with patch.object(server, "write_json_atomic", wraps=server.write_json_atomic) as writes:
                asyncio.run(server.update_advanced_config({"reading_progress_save_interval": 0}))
                self.assertEqual(sum(call.args[0] == self.path for call in writes.call_args_list), 1)
            config = server.load_config()
            self.assertEqual(config["reading_progress"]["waiting"]["paragraph_index"], 3)
            self.assertEqual(config["reading_progress_save_interval"], 0)
            timer.return_value.cancel.assert_called_once()
            self.assertFalse(server._pending_progress)

    def test_progress_timer_uses_remaining_interval_and_retries_a_failed_background_save(self):
        server = self.server
        server._save_config_changes({"reading_progress_save_interval": 30})
        server._last_reading_progress_save = 100
        with patch.object(server.threading, "Timer") as timer, patch.object(server.time, "time", return_value=124):
            server.set_reading_progress("test", 1, 6)
            delay, callback = timer.call_args.args
            self.assertAlmostEqual(delay, 6)
            with patch.object(server, "write_json_atomic", side_effect=OSError("busy")):
                callback()
            self.assertTrue(server._pending_progress)
            self.assertEqual(timer.call_count, 2)
            timer.call_args.args[1]()
            self.assertEqual(server.load_config()["reading_progress"]["test"]["paragraph_index"], 6)
            self.assertFalse(server._pending_progress)
            self.assertIsNone(server._progress_timer)

    def test_failed_settings_update_keeps_runtime_settings(self):
        server = self.server
        first = {"reading_progress_save_interval": 9, "import_jobs_max": "invalid"}
        with self.assertRaises(HTTPException):
            asyncio.run(server.update_advanced_config(first))
        with patch.object(server, "write_json_atomic", side_effect=OSError("full")):
            with self.assertRaises(OSError):
                asyncio.run(server.update_advanced_config({"reading_progress_save_interval": 9}))
        self.assertEqual(server.READING_PROGRESS_SAVE_INTERVAL, 0.0)
        self.assertEqual(server.CONFIG["reading_progress_save_interval"], 3.0)

    def test_independent_server_updates_keep_both_books_and_references(self):
        server = self.server
        root = str(Path(server.__file__).parent)
        server.set_reading_progress("first", 2, 7)
        server._remember_ref("first.wav", "One")
        subprocess.run(
            [sys.executable, "-c", """
import server
server.set_reading_progress("second", 3, 8)
server._remember_ref("second.wav", "Two")
server._save_config_changes({"tts": {"preload_count": 7}})
"""],
            cwd=self.path.parent, env=dict(os.environ, PYTHONPATH=root), check=True, timeout=60,
        )
        # 当前进程仍持有旧配置，写入其他字段时应合并磁盘中的最新值。
        server._remember_ref("third.wav", "Three")
        server.set_reading_progress("first", 5, 1)
        server.flush_reading_progress()
        config = server.load_config()
        self.assertEqual(config["reading_progress"]["first"]["chapter_index"], 5)
        self.assertEqual(config["reading_progress"]["second"]["chapter_index"], 3)
        self.assertEqual(config["tts"]["preload_count"], 7)
        self.assertEqual([r["path"] for r in config["tts"]["saved_refs"]],
                         ["third.wav", "second.wav", "first.wav"])

    def test_late_flush_cannot_revert_newer_progress(self):
        server = self.server
        server.READING_PROGRESS_SAVE_INTERVAL = 60
        server._last_reading_progress_save = time.time()
        with patch.object(server, "_schedule_progress_flush"):
            server.set_reading_progress("same", 2, 5)
            server.set_reading_progress("local", 1, 6)
        config = server.load_config()
        config["reading_progress"]["same"] = {
            "chapter_index": 0, "paragraph_index": 3, "updated_at": time.time() + 1,
        }
        server.write_json_atomic(self.path, config)
        progress = asyncio.run(server.get_progress("same", None))
        self.assertEqual(progress, {"chapter_index": 0, "paragraph_index": 3})
        server.flush_reading_progress()
        saved = server.load_config()["reading_progress"]
        self.assertEqual(saved["same"]["chapter_index"], 0)
        self.assertEqual(saved["local"]["paragraph_index"], 6)

    def test_invalid_progress_does_not_reset_position(self):
        server = self.server
        client = TestClient(server.app)
        response = client.post("/api/progress", data={
            "book_id": "book", "chapter_index": "4", "paragraph_index": "15",
        })
        self.assertEqual(response.status_code, 200)
        for payload in ([], {}, {"book_id": "book"}, {"book_id": "book", "chapter_index": None},
                        {"book_id": "book", "chapter_index": -1},
                        {"book_id": "book", "chapter_index": 0, "paragraph_index": "bad"}):
            with self.subTest(payload=payload):
                self.assertEqual(client.post("/api/progress", json=payload).status_code, 400)
        self.assertEqual(client.get("/api/progress", params={"book_id": "book"}).json(),
                         {"chapter_index": 4, "paragraph_index": 15})

    def test_reducing_cache_limit_evicts_oldest_books_immediately(self):
        server = self.server
        server._book_cache.update({"old": (), "new": ()})
        asyncio.run(server.update_advanced_config({"cache_max_books": 1}))
        self.assertEqual(list(server._book_cache), ["new"])
        asyncio.run(server.update_advanced_config({"cache_max_books": 0}))
        self.assertFalse(server._book_cache)

    def test_invalid_advanced_limits_do_not_trim_history_or_change_settings(self):
        client = TestClient(self.server.app)
        self.addCleanup(client.close)
        before = self.server.load_config()
        with patch.object(self.server, "_compact_import_jobs") as compact:
            for key, value in (("cache_max_books", 1.5), ("import_jobs_max", 1.2),
                               ("cache_max_books", True), ("import_jobs_max", False),
                               ("reading_progress_save_interval", True)):
                with self.subTest(key=key, value=value):
                    response = client.post("/api/config/advanced", json={key: value})
                    self.assertEqual(response.status_code, 400)
            compact.assert_not_called()
        self.assertEqual(self.server.load_config(), before)
