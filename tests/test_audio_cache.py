import asyncio
import base64
import io
import unittest
import wave
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi.testclient import TestClient

from tests.support import load_test_server


def wav_bytes():
    data = io.BytesIO()
    with wave.open(data, "wb") as stream:
        stream.setparams((1, 2, 24000, 0, "NONE", ""))
        stream.writeframes(b"\x01\x00" * 128)
    return data.getvalue()


class AudioCacheTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_server()

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name) / "cache"
        directory = patch.object(self.server, "AUDIO_CACHE_DIR", self.cache)
        directory.start()
        self.addCleanup(directory.stop)
        self.client = TestClient(self.server.app)
        self.addCleanup(self.client.close)

    def save(self, payload):
        return self.client.post("/api/tts/cache", json={
            "cache_key": "same", "audio_data": base64.b64encode(payload).decode("ascii"),
        })

    async def send_after_change(self, clear):
        # FastAPI 的路由返回 Response 后，ASGI 才真正发送文件。
        response = await self.server.get_audio_cache("same")
        if clear:
            await self.server.clear_audio_cache()
        else:
            await self.server.save_audio_cache("same", base64.b64encode(b"ID3new").decode("ascii"))
        messages = []

        async def send(message):
            messages.append(message)

        await response({"method": "GET", "headers": []}, None, send)
        headers = dict(messages[0]["headers"])
        body = b"".join(message["body"] for message in messages[1:])
        return headers, body

    def test_read_uses_same_version_for_type_and_body_when_replaced(self):
        audio = wav_bytes()
        self.assertEqual(self.save(audio).status_code, 200)
        headers, body = asyncio.run(self.send_after_change(clear=False))
        self.assertEqual(headers[b"content-type"], b"audio/wav")
        self.assertEqual(body, audio)
        later = self.client.get("/api/tts/cache?cache_key=same")
        self.assertEqual(later.content, b"ID3new")
        self.assertEqual(later.headers["content-type"], "audio/mpeg")

    def test_clear_does_not_break_in_flight_read(self):
        audio = wav_bytes()
        self.assertEqual(self.save(audio).status_code, 200)
        _, body = asyncio.run(self.send_after_change(clear=True))
        self.assertEqual(body, audio)
        self.assertEqual(self.client.get("/api/tts/cache?cache_key=same").status_code, 204)
        self.assertFalse(list(self.cache.glob(".read-*")))

    def test_ranges_keep_response_contract_and_cleanup_their_snapshots(self):
        audio = wav_bytes()
        self.assertEqual(self.save(audio).status_code, 200)
        target = self.server.get_audio_cache_path("same")
        for value, status in (("bytes=4-9", 206), ("bytes=900-999", 416)):
            with self.subTest(range=value):
                result = self.client.get("/api/tts/cache?cache_key=same", headers={"Range": value})
                self.assertEqual(result.status_code, status)
                if status == 206:
                    self.assertEqual(result.content, audio[4:10])
                    self.assertEqual(result.headers["content-range"], f"bytes 4-9/{len(audio)}")
                self.assertTrue(target.exists())
                self.assertFalse(list(self.cache.glob(".read-*")))

    def test_read_only_cache_still_serves_complete_audio(self):
        audio = wav_bytes()
        self.assertEqual(self.save(audio).status_code, 200)
        with patch.object(Path, "hardlink_to", side_effect=PermissionError("read only")):
            result = self.client.get("/api/tts/cache?cache_key=same")
            self.assertEqual(result.headers["content-type"], "audio/wav")
            self.assertEqual(result.content, audio)

    def test_non_audio_and_truncated_wav_cannot_replace_a_valid_entry(self):
        audio = wav_bytes()
        self.assertEqual(self.save(audio).status_code, 200)
        for invalid in (b'{"error":"not audio"}', b"RIFF", audio[:-10]):
            with self.subTest(invalid=invalid[:12]):
                self.assertEqual(self.save(invalid).status_code, 400)
                self.assertEqual(self.client.get("/api/tts/cache?cache_key=same").content, audio)

    def test_corrupt_cache_is_a_miss_and_empty_stats_are_consistent(self):
        before = self.client.get("/api/tts/cache/stats").json()
        self.assertFalse(self.cache.exists())
        self.cache.mkdir()
        target = self.server.get_audio_cache_path("same")
        for invalid in (b"", b"not audio", wav_bytes()[:-10]):
            with self.subTest(invalid=invalid[:12]):
                target.write_bytes(invalid)
                self.assertEqual(self.client.get("/api/tts/cache?cache_key=same").status_code, 204)
        self.assertEqual(self.client.delete("/api/tts/cache").status_code, 200)
        self.assertFalse(target.exists())
        self.assertFalse(list(self.cache.glob(".read-*")))
        self.assertEqual(self.client.get("/api/tts/cache/stats").json(), before)

    def test_failed_replace_keeps_original_and_removes_partial_write(self):
        audio = wav_bytes()
        self.assertEqual(self.save(audio).status_code, 200)
        old_files = set(self.cache.iterdir())
        with patch.object(self.server.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(self.server.HTTPException) as raised:
                asyncio.run(self.server.save_audio_cache("same", base64.b64encode(b"ID3new").decode("ascii")))
        self.assertEqual(raised.exception.status_code, 500)
        self.assertEqual(set(self.cache.iterdir()), old_files)
        self.assertEqual(self.client.get("/api/tts/cache?cache_key=same").content, audio)
