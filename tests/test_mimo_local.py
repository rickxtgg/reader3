import asyncio
import base64
import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

from tests.support import load_test_server
from tests.test_tts_proxy import wav


class MimoLocalTests(unittest.TestCase):
    library = "/api/tts/mimo/samples"

    def setUp(self):
        self.server = load_test_server()
        self.local = self.server.mimo_local
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.key = root / "mimo-key.json"
        self.samples = root / "samples"
        for guard in (patch.multiple(self.local, KEY_FILE=self.key, SAMPLES=self.samples),
                      patch.object(self.server.mimo_tts, "RATE_FILE", root / "rate.json"),
                      patch.dict(os.environ, MIMO_API_KEY=""),
                      patch.object(self.server, "_current_config", return_value=self.server.DEFAULT_CONFIG)):
            guard.start()
            self.addCleanup(guard.stop)
        self.origin = "http://127.0.0.1:8123"
        self.client = TestClient(self.server.app, base_url=self.origin, headers={"origin": self.origin})
        self.addCleanup(self.client.close)
        self.calls = []
        self.upstream = httpx.AsyncClient(transport=httpx.MockTransport(self.respond))
        self.addCleanup(lambda: asyncio.run(self.upstream.aclose()))
        client = patch.object(self.server, "HTTP_CLIENT", self.upstream)
        client.start()
        self.addCleanup(client.stop)

    def respond(self, request):
        self.calls.append((request.headers["api-key"], json.loads(request.content)))
        payload = base64.b64encode(wav(b"\0\0" * 12)).decode()
        return httpx.Response(200, json={"choices": [{"message": {"audio": {"data": payload}}}]})

    def speak(self, **kwargs):
        return self.client.post("/api/tts/speak", json={"engine": "mimo", "text": "测试", **kwargs})

    def upload(self, audio, name, filename="sample.wav"):
        return self.client.post(self.library, data={"name": name}, files={"file": (filename, audio)})

    def test_key_management_is_local_and_never_echoes_secrets(self):
        url = "/api/tts/mimo/key"
        data = {"api_key": "dummy-test-secret"}
        self.assertEqual(self.client.post(url, json=data, headers={"origin": "https://other.test"}).status_code, 403)
        self.assertEqual(self.speak().json()["detail"]["error_code"], "MIMO_CONFIG_ERROR")
        self.assertEqual(self.client.post(url, json=data).json(), {"configured": True})
        bad = self.client.post(url, json={"api_key": [data["api_key"]]})
        self.assertEqual(bad.status_code, 400)
        self.assertNotIn(data["api_key"], bad.text)
        self.assertNotIn(data["api_key"], self.client.get("/api/config").text)
        self.assertNotIn(data["api_key"], str(self.local.settings({})))
        self.assertEqual(self.speak(voice="茉莉").status_code, 200)
        self.assertEqual(self.calls[0][0], data["api_key"])
        self.assertEqual(self.calls[0][1]["audio"]["voice"], "茉莉")
        with patch.dict(os.environ, MIMO_API_KEY="test-environment"):
            self.assertEqual(self.client.post(url, json=data).status_code, 409)
            self.assertEqual(self.local.api_key(), "test-environment")
        self.assertEqual(self.client.post(url, json={"api_key": ""}).json(), {"configured": False})
        self.assertFalse(self.key.exists())

    def test_samples_are_opt_in_and_only_selected_by_verified_content_id(self):
        url = "/api/tts/mimo/samples"
        self.assertEqual(self.client.post(url, files={"file": ("bad.wav", b"bad")}).status_code, 400)
        audio = wav(b"\1\0" * 10)
        def upload():
            return self.client.post(url, files={"file": ("../测试.wav", audio)}).json()
        row = upload()
        self.assertEqual(upload(), row)
        self.assertEqual(row["name"], "测试")
        self.assertEqual(self.local.settings({})["samples"], [row])
        with patch.dict(os.environ, MIMO_API_KEY="dummy"):
            self.assertEqual(self.speak(mode="clone", sample="../private.wav").status_code, 400)
            self.assertEqual(self.speak(mode="clone", sample=row["id"]).status_code, 200)
            self.assertEqual(self.calls[0][1]["audio"]["voice"],
                             "data:audio/wav;base64," + base64.b64encode(audio).decode())
            next(self.samples.iterdir()).write_bytes(wav(b"\2\0" * 10))
            self.assertEqual(self.speak(mode="clone", sample=row["id"]).status_code, 400)
            self.assertEqual(len(self.calls), 1)

    def test_designed_audio_is_named_replayable_and_removed_without_touching_the_original(self):
        audio = wav(b"\x01\x00" * 20)
        original = self.samples.parent / "sample.wav"
        original.write_bytes(audio)
        row = self.upload(original.read_bytes(), "  清晨  ").json()
        self.assertEqual(row["name"], "清晨")
        url = f"{self.library}/{row['id']}"
        renamed = self.client.post(url + "/rename", json={"name": "雨声"}).json()
        self.assertEqual(renamed, {"id": row["id"], "name": "雨声"})
        self.assertEqual(self.upload(audio, "重复导入").json(), renamed)
        self.assertEqual(self.local.settings({})["samples"], [renamed])

        response = self.client.post(url + "/audio")
        self.assertEqual(response.content, audio)
        self.assertEqual(response.headers["content-type"], "audio/wav")
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(self.client.post(url + "/delete").json(), {"id": row["id"]})
        self.assertEqual(self.local.settings({})["samples"], [])
        self.assertEqual(self.client.post(url + "/audio").status_code, 400)
        self.assertEqual(original.read_bytes(), audio)
        self.assertFalse(self.calls)

    def test_concurrent_uploads_deduplicate_by_content_and_disambiguate_names(self):
        audio = wav(b"\x01\x00" * 12)
        other = wav(b"\x02\x00" * 12)
        with ThreadPoolExecutor(3) as pool:
            rows = list(pool.map(lambda data: self.upload(data, "旁白").json(), [audio, audio, other]))
        self.assertEqual(rows[0], rows[1])
        self.assertNotEqual(rows[0]["id"], rows[2]["id"])
        names = sorted(p["name"] for p in self.local.settings({})["samples"])
        self.assertEqual(names, ["旁白", "旁白 (2)"])

    def test_library_rejects_other_origins_invalid_names_and_external_substitutions(self):
        audio = wav(b"\x01\x00" * 12)
        row = self.upload(audio, "旁白").json()
        url = f"{self.library}/{row['id']}"
        foreign = {"origin": "http://other.example"}
        upload = self.client.post(self.library, files={"file": ("bad.wav", audio)}, headers=foreign)
        self.assertEqual(upload.status_code, 403)
        for name in ("  ", "..", "../逃逸", "name:stream", "名" * 41):
            self.assertEqual(self.client.post(url + "/rename", json={"name": name}).status_code, 400)
        for action in ("/audio", "/rename", "/delete"):
            response = self.client.post(url + action, json={"name": "新名字"}, headers=foreign)
            self.assertEqual(response.status_code, 403)
            self.assertEqual(self.client.get(url + action).status_code, 405)
        self.assertEqual(self.local.settings({})["samples"], [row])
        target = next(self.samples.glob("*.wav"))
        replacement = wav(b"\x02\x00" * 12)
        target.write_bytes(replacement)
        for action in ("/audio", "/rename", "/delete"):
            response = self.client.post(url + action, json={"name": "新名字"})
            self.assertEqual(response.status_code, 400)
        self.assertEqual(self.upload(audio, "覆盖").status_code, 400)
        self.assertEqual(target.read_bytes(), replacement)
        self.assertFalse(self.calls)

    def test_invalid_wav_and_id3_only_files_are_rejected_but_extra_chunks_and_mp3_tags_work(self):
        audio = wav(b"\x01\x00" * 12)
        tag = b"ID3\x04\x00\x00\x00\x00\x01\x00" + bytes(128)
        frame = b"\xff\xfb\x90\x64" + bytes(413)
        for invalid in (audio[:-1], wav(b""), audio[:20] + bytes(8) + audio[28:], audio.replace(b"fmt ", b"LIST"),
                        audio.replace(b"data", b"JUNK"), b"RIFF" + bytes(4) + b"WAVE" + bytes(64)):
            self.assertEqual(self.upload(invalid, "无效").status_code, 400)
        for invalid in (tag, tag + b"bad audio", tag + b"\xff\xff\xff\xff" + bytes(12)):
            self.assertEqual(self.upload(invalid, "无效", "a.mp3").status_code, 400)
        chunk = b"JUNK\x01\x00\x00\x00f\x00"
        stereo = bytearray(audio[:12] + chunk + audio[12:])
        stereo[4:8] = (len(stereo) - 8).to_bytes(4, "little")
        stereo[32:34] = b"\x02\x00"
        stereo[38:42] = (96000).to_bytes(4, "little")
        stereo[42:44] = b"\x04\x00"
        self.assertEqual(self.upload(bytes(stereo), "立体声").status_code, 200)
        for recording in (frame, tag + frame):
            row = self.upload(recording, "示例", "a.mp3").json()
            raw = self.client.post(f"{self.library}/{row['id']}/audio")
            self.assertEqual(raw.headers["content-type"], "audio/mpeg")
            self.assertEqual(raw.content, recording)

    def test_linked_samples_cannot_be_listed_played_or_overwritten(self):
        audio = wav(b"\x01\x00" * 12)
        row = self.upload(audio, "旁白").json()
        target = next(self.samples.glob("*.wav"))
        # 不要求 Windows 运行测试的用户具有创建符号链接的权限。
        with patch.object(Path, "is_symlink", lambda path: path == target):
            self.assertEqual(self.local.settings({})["samples"], [])
            self.assertEqual(self.upload(audio, "旁白").status_code, 409)
            for action in ("audio", "delete", "rename"):
                url = f"{self.library}/{row['id']}/{action}"
                self.assertEqual(self.client.post(url, json={"name": "新名字"}).status_code, 400)
        with patch.object(Path, "is_symlink", lambda path: path == self.samples):
            self.assertEqual(self.local.settings({})["samples"], [])
            self.assertEqual(self.upload(audio, "旁白").status_code, 409)
        self.assertEqual(target.read_bytes(), audio)

    def test_cancelled_preview_stops_pending_synthesis_before_first_audio(self):
        released = []
        async def delayed(*args, **kwargs):
            try:
                await asyncio.sleep(30)
            finally:
                released.append(True)

        request = AsyncMock()
        request.is_disconnected.return_value = False
        request.receive.return_value = {"type": "http.disconnect"}
        with patch.object(self.server.mimo_tts, "synthesize", delayed):
            data = self.local.Speech(engine="mimo", text="试听", stream=True)
            response = asyncio.run(self.server.speak_mimo(data, request))
        self.assertEqual(response.status_code, 499)
        self.assertEqual(released, [True])

    def test_disconnect_between_fast_parts_prevents_follow_up_requests(self):
        async def run():
            disconnected = asyncio.Event()

            async def receive():
                await disconnected.wait()
                return {"type": "http.disconnect"}

            async def reply(request):
                response = self.respond(request)
                disconnected.set()
                await asyncio.sleep(0.01)  # 短于旧的 250 ms 轮询间隔。
                return response

            data = self.local.Speech(engine="mimo", text="长" * 2200)
            async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as upstream:
                with patch.object(self.server, "HTTP_CLIENT", upstream):
                    for _ in range(2):  # 第二次请求开始时已断线。
                        request = self.server.Request({"type": "http"}, receive=receive)
                        response = await asyncio.wait_for(self.server.speak_mimo(data, request), timeout=2)
                        self.assertEqual(response.status_code, 499)
                        self.assertFalse(self.server.mimo_tts._gate.locked())

        with patch.object(self.local, "api_key", return_value="test-credential"):
            asyncio.run(run())
        self.assertEqual(len(self.calls), 1)

    def test_legacy_engine_and_caller_supplied_upstream_are_rejected(self):
        with patch.dict(os.environ, MIMO_API_KEY="dummy"):
            for engine in ["edge", "mimo"]:
                self.assertEqual(self.client.get("/api/tts/speak", params={"engine": engine, "text": "test"}).status_code, 400)
            for field in ("api_url", "api_key", "ref_audio_path"):
                self.assertEqual(self.speak(**{field: "user-provided"}).status_code, 422)
            self.assertEqual(self.calls, [])
            self.assertEqual(len(self.client.get("/api/tts/voices").json()["voices"]), 9)
