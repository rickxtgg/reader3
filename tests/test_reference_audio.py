import asyncio
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from tests.support import load_test_server


class ReferenceAudioTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.uploads = self.root / "refs"
        self.config_path = self.root / "config.json"
        state = patch.multiple(
            self.server, CONFIG_FILE=str(self.config_path), TTS_REF_UPLOAD_DIR=self.uploads,
            CONFIG={}, _config_version=None, _pending_progress={}, _progress_timer=None,
            READING_PROGRESS_SAVE_INTERVAL=0, IMPORT_JOBS_MAX=10, BOOK_CACHE_MAX=10,
        )
        state.start()
        self.addCleanup(state.stop)
        self.config_path.write_text("{}", encoding="utf-8")
        self.server._current_config()
        self.client = TestClient(self.server.app, raise_server_exceptions=False)
        self.addCleanup(self.client.close)

    def refs(self):
        return self.client.get("/api/tts/refs").json()["refs"]

    def test_delete_only_the_selected_transcript_and_keep_path_only_api(self):
        path = "sample & #1.wav"
        for text in ("hello", "你好", ""):
            result = self.client.post("/api/tts/refs", json={"path": path, "prompt": text})
            self.assertEqual(result.status_code, 200)
        self.client.delete("/api/tts/refs", params={"path": path, "prompt": "你好"})
        self.assertEqual([item["prompt"] for item in self.refs()], ["", "hello"])
        self.client.delete("/api/tts/refs", params={"path": path, "prompt": ""})
        self.assertEqual(self.refs(), [{"path": path, "prompt": "hello"}])
        self.client.delete("/api/tts/refs", params={"path": path})
        self.assertEqual(self.refs(), [])

    def test_invalid_paths_and_empty_upload_cannot_create_records(self):
        self.assertEqual(self.client.post("/api/tts/refs", json={"path": ' "" '}).status_code, 400)
        result = self.client.post("/api/tts/upload-ref", files={"file": ("empty.wav", b"")})
        self.assertEqual(result.status_code, 400)
        self.assertFalse(list(self.uploads.glob("*")))
        self.assertEqual(self.refs(), [])

    def test_upload_failure_cannot_destroy_a_previous_file_with_the_same_name(self):
        def upload(data):
            return self.client.post("/api/tts/upload-ref", files={"file": ("sample.wav", data, "audio/wav")})

        with patch("time.time", return_value=123):
            first = upload(b"previous recording")
            self.assertEqual(first.status_code, 200)
            path = Path(first.json()["path"])
            with patch.object(self.server, "_remember_ref", side_effect=OSError("disk full")):
                self.assertEqual(upload(b"replacement").status_code, 500)
        self.assertTrue(path.is_file())
        self.assertEqual(path.read_bytes(), b"previous recording")
        self.assertEqual(list(self.uploads.iterdir()), [path])
        self.assertEqual(self.refs(), [{"path": str(path), "prompt": "sample"}])

    def test_directory_accepts_only_real_audio_files_and_preserves_previous_on_failure(self):
        endpoint = "/api/tts/ref-dir"
        for name in ("a.WAV", "z.aac", "ignore.txt"):
            (self.root / name).write_bytes(b"input")
        (self.root / "directory.mp3").mkdir()
        self.assertEqual(self.client.post(endpoint, json={"dir_path": str(self.root)}).status_code, 200)
        before = self.client.get(endpoint).json()
        self.assertEqual([row["name"] for row in before["files"]], ["a.WAV", "z.aac"])
        for path in (self.root / "missing", self.root / "ignore.txt"):
            self.assertEqual(self.client.post(endpoint, json={"dir_path": str(path)}).status_code, 400)
            self.assertEqual(self.client.get(endpoint).json(), before)
        self.client.post(endpoint, json={"dir_path": ""})
        self.assertEqual(self.client.get(endpoint).json(), {"dir_path": "", "files": []})

    def test_bad_legacy_rows_do_not_break_adding_or_removing_valid_entries(self):
        self.server._save_config_changes({"tts": {"saved_refs": [
            None, {"path": 5}, {}, {"path": "kept.wav"}, "old.wav",
        ]}})
        result = self.client.post("/api/tts/refs", json={"path": "new.wav"})
        self.assertEqual(result.status_code, 200)
        self.assertEqual([item["path"] for item in self.refs()], ["new.wav", "kept.wav", "old.wav"])
        self.client.delete("/api/tts/refs", params={"path": "new.wav"})
        config = json.loads(self.config_path.read_text("utf-8"))
        self.assertEqual([item["path"] for item in config["tts"]["saved_refs"]], ["kept.wav", "old.wav"])

    def proxy(self, upstream):
        proxy = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
        self.addCleanup(lambda: asyncio.run(proxy.aclose()))
        return patch.object(self.server, "HTTP_CLIENT", proxy)

    def test_upstream_failure_is_not_an_empty_list_or_successful_upload(self):
        params = {"api_url": "http://tts.test"}
        with self.proxy(lambda req: httpx.Response(503, json={"message": "offline"})):
            for name in ("presets", "uploaded_audios", "projects"):
                result = self.client.get(f"/api/indextts/{name}", params=params)
                self.assertEqual(result.status_code, 503)
                self.assertIn("offline", result.json()["detail"])
        with self.proxy(lambda req: httpx.Response(200, text="not JSON")):
            response = self.client.post("/api/tts/upload-indextts-ref", params=params,
                                        files={"file": ("abc.wav", b"audio")})
            self.assertEqual(response.status_code, 502)
        self.assertEqual(self.refs(), [])

    def test_index_upload_can_be_used_after_local_favorites_write_failure(self):
        def upload(request):
            self.assertIn(b"recording bytes", request.content)
            return httpx.Response(200, json={"file_path": "remote/test.wav"})

        with self.proxy(upload), patch.object(self.server, "_remember_ref", side_effect=OSError("disk full")):
            result = self.client.post("/api/tts/upload-indextts-ref", params={"api_url": "http://tts.test"},
                                      files={"file": ("abc.wav", b"recording bytes")})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["path"], "remote/test.wav")
        self.assertIn("disk full", result.json()["warning"])

    def test_preload_invalid_values_do_not_replace_the_saved_setting(self):
        for valid in (-1, 0, 7):
            self.assertEqual(self.client.post("/api/tts/preload", json={"count": valid}).status_code, 200)
        for invalid in (-2, True, 2.5):
            self.assertEqual(self.client.post("/api/tts/preload", json={"count": invalid}).status_code, 422)
        self.assertEqual(self.server.load_config()["tts"]["preload_count"], 7)
