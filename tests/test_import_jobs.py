import asyncio
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

from tests.support import load_test_server


class ImportJobTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.pool = Mock()
        self.futures = []

        def submit(*args):
            future = Future()
            self.futures.append(future)
            return future

        self.pool.submit.side_effect = submit
        state = patch.multiple(
            self.server, IMPORT_JOBS={}, IMPORT_JOBS_MAX=2, EXECUTOR=self.pool,
            CONFIG_FILE=str(self.root / "config.json"), _config_version=None,
            TRASH_INDEX=self.root / "trash.json",
            BOOKS_INDEX_FILE=str(self.root / "books.json"),
            CONFIG={"book_directories": [str(self.root)]},
        )
        state.start()
        self.addCleanup(state.stop)
        self.client = TestClient(self.server.app)

    def enqueue(self, temporary=True):
        path = self.root / f"task-{len(self.futures)}" / "sample.epub"
        path.parent.mkdir()
        path.write_bytes(b"original")
        key = self.server._schedule_import(str(path), str(self.root), temp_input=temporary)
        return key, path, self.futures[-1]

    def jobs(self):
        return {job["id"]: job for job in self.client.get("/api/import/jobs").json()["jobs"]}

    def retry(self, key):
        return self.client.post("/api/import/retry", params={"job_id": key})

    def test_completion_trims_history_when_all_jobs_were_submitted_while_busy(self):
        tasks = [self.enqueue() for _ in range(4)]
        self.assertEqual(len(self.jobs()), 4)
        for _, _, future in tasks:
            future.set_result({"status": "error", "error": "cannot convert"})
        self.assertEqual(set(self.jobs()), {tasks[2][0], tasks[3][0]})
        self.assertEqual([p.exists() for _, p, _ in tasks], [False, False, True, True])

    def test_pending_jobs_do_not_evict_retryable_inputs_and_source_files_are_never_cleaned(self):
        self.server.IMPORT_JOBS_MAX = 1
        first, source, failed = self.enqueue(temporary=False)
        failed.set_exception(RuntimeError("failure"))
        second, upload, pending = self.enqueue()
        self.assertIn(first, self.jobs())
        self.assertTrue(self.jobs()[first]["can_retry"])
        self.assertFalse(self.jobs()[second]["can_retry"])
        pending.set_exception(RuntimeError("new failure"))
        self.assertNotIn(first, self.jobs())
        self.assertEqual(source.read_bytes(), b"original")
        self.assertTrue(upload.exists())

    def test_missing_source_and_completed_upload_do_not_offer_impossible_retries(self):
        key, path, future = self.enqueue()
        with patch.object(self.server, "_register_published_book", return_value=True):
            future.set_result({"status": "skipped", "book_id": "test", "base_dir": str(self.root)})
        self.assertFalse(path.parent.exists())
        self.assertEqual(self.retry(key).status_code, 410)
        self.assertFalse(self.jobs()[key]["can_retry"])
        key, path, future = self.enqueue(temporary=False)
        future.set_result({"status": "error", "error": "read error"})
        path.unlink()
        self.assertFalse(self.jobs()[key]["can_retry"])
        self.assertEqual(self.retry(key).status_code, 410)
        self.assertEqual(self.pool.submit.call_count, 2)

    def test_duplicate_retry_only_submits_once_and_stale_callback_is_ignored(self):
        key, path, old = self.enqueue()
        old.set_exception(RuntimeError("first failure"))
        entered, release = Event(), Event()
        current = Future()

        def submit(*args):
            entered.set()
            self.assertTrue(release.wait(5))
            return current

        def retry():
            try:
                asyncio.run(self.server.import_retry(key))
                return 200
            except HTTPException as exc:
                return exc.status_code

        self.pool.submit.side_effect = submit
        with ThreadPoolExecutor(max_workers=2) as workers:
            one = workers.submit(retry)
            self.assertTrue(entered.wait(5))
            two = workers.submit(retry)
            release.set()
            self.assertCountEqual([one.result(), two.result()], [200, 400])
        self.assertEqual(self.pool.submit.call_count, 2)
        self.server._make_import_callback(key)(old)
        self.assertEqual(self.jobs()[key]["status"], "queued")
        self.assertTrue(path.exists())
        current.set_exception(RuntimeError("retry failed"))
        self.assertEqual(self.jobs()[key]["error"], "retry failed")

    def test_broken_pool_is_replaced_on_next_submission_without_resubmitting_finished_work(self):
        key, path, failed = self.enqueue()
        failed.set_exception(BrokenProcessPool("worker stopped"))
        self.pool.submit.side_effect = BrokenProcessPool("pool unavailable")
        new = Mock()
        new.submit.return_value = Future()
        with patch("concurrent.futures.ProcessPoolExecutor", return_value=new):
            self.assertEqual(self.retry(key).status_code, 200)
        new.submit.assert_called_once()
        self.assertTrue(path.exists())
        self.assertEqual(self.jobs()[key]["status"], "queued")
        self.assertNotIn("error", self.jobs()[key])

    def test_registration_is_active_until_index_commit_and_does_not_block_polling(self):
        key, path, future = self.enqueue()
        entered, release = Event(), Event()
        before = self.client.get("/api/import/jobs").json()["library_revision"]

        def register(*args):
            entered.set()
            self.assertTrue(release.wait(5))
            self.server.add_to_books_index("test", str(self.root), "test")
            return True

        with patch.object(self.server, "_register_published_book", register), ThreadPoolExecutor() as pool:
            done = pool.submit(future.set_result, {"status": "done", "book_id": "test", "base_dir": str(self.root)})
            self.assertTrue(entered.wait(5))
            try:
                self.assertTrue(self.jobs()[key]["running"])
                self.assertEqual(self.client.get("/api/import/jobs").json()["library_revision"], before)
                self.assertTrue(path.exists())
            finally:
                release.set()
            done.result()
        self.assertFalse(path.exists())
        self.assertEqual(self.jobs()[key]["status"], "done")
        self.assertNotEqual(self.client.get("/api/import/jobs").json()["library_revision"], before)

    def test_shutdown_waits_for_completion_and_cleans_only_its_upload(self):
        _, upload, pending = self.enqueue()
        _, source, failed = self.enqueue(temporary=False)
        failed.set_exception(RuntimeError("failure"))

        def shutdown(wait):
            self.assertTrue(wait)
            self.assertTrue(upload.exists())
            pending.set_exception(RuntimeError("failure"))

        self.pool.shutdown.side_effect = shutdown
        self.server._shutdown_imports()
        self.assertFalse(upload.parent.exists())
        self.assertTrue(source.exists())
        self.assertIsNone(self.server.EXECUTOR)
        self.assertEqual(self.jobs(), {})

    def test_upload_cancelled_while_reading_leaves_no_temporary_directory(self):
        upload = Mock(filename="interrupted.epub", read=AsyncMock(side_effect=asyncio.CancelledError()))
        staged = self.root / "partial"
        staged.mkdir()
        with patch.object(self.server.tempfile, "mkdtemp", return_value=str(staged)):
            with self.assertRaises(asyncio.CancelledError):
                asyncio.run(self.server._handle_upload_files([upload], str(self.root), False))
        self.assertFalse(staged.exists())
        self.pool.submit.assert_not_called()

    def test_directory_reports_accepted_jobs_and_skips_conversion_workspace(self):
        for prefix in (".reader3-import-", ".reader3-convert-"):
            temp = self.root / (prefix + "abcdef")
            temp.mkdir()
            (temp / "draft.converted.epub").touch()
        (self.root / "good.epub").touch()
        (self.root / "bad.epub").touch()

        def submit(path, *args):
            if Path(path).name == "bad.epub":
                raise RuntimeError("temporarily unavailable")
            return Path(path).name

        with patch.object(self.server, "_schedule_import", submit), \
                patch.object(self.server, "_current_config", return_value=self.server.CONFIG):
            result = self.client.post("/api/import/directory", json={"path": str(self.root)}).json()
        self.assertEqual(result["jobs"], ["good.epub"])
        self.assertEqual(result["count"], 1)
        self.assertIn("bad.epub", result["errors"][0])
        for endpoint in ("book", "directory"):
            for payload in ([], {"path": True}, {}):
                response = self.client.post("/api/import/" + endpoint, json=payload)
                self.assertEqual(response.status_code, 400)

    def test_sanitize_option_does_not_treat_false_strings_as_true(self):
        (self.root / "a file.epub").touch()
        with patch.object(self.server, "_current_config", return_value=self.server.CONFIG):
            for value in (False, "false", "0", 0, True, "true", "1", 1):
                response = self.client.post("/api/import/directory", json={
                    "path": str(self.root), "sanitize": value,
                })
                self.assertEqual(response.status_code, 200)
                self.assertIs(self.pool.submit.call_args.args[-1], value in (True, "true", "1"))
            bad = self.client.post("/api/import/directory", json={"path": str(self.root), "sanitize": []})
            self.assertEqual(bad.status_code, 400)

    def test_empty_upload_is_rejected_and_valid_sibling_is_still_queued(self):
        with patch.object(self.server, "_current_config", return_value=self.server.CONFIG):
            response = self.client.post("/api/import/upload-books", files=[
                ("files", ("empty.epub", b"")), ("files", ("valid.epub", b"data")),
            ])
        try:
            self.assertEqual(response.status_code, 200)
            self.assertEqual(len(response.json()["jobs"]), 1)
            self.assertIn("empty.epub", response.json()["errors"][0])
            self.assertEqual(self.pool.submit.call_count, 1)
        finally:
            for job in self.server.IMPORT_JOBS.values():
                self.server._cleanup_temp_input(job)
