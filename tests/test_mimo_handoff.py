"""桌面阅读器和已配对的两个设备共用电脑端的 MiMo 设置和合成服务。"""
import asyncio
import base64
import json
import unittest
from unittest.mock import patch

import httpx
from bs4 import BeautifulSoup
from fastapi.testclient import TestClient

from tests import test_lan
from tests.test_mimo_tts import completion, event
from tests.test_tts_proxy import AudioStream, wav


class MimoHandoffTests(unittest.TestCase):
    def setUp(self):
        # 复用局域网测试的临时书架、真实配对页和独立的会话 cookie。
        lan = self.lan = test_lan.LanTests()
        self.addCleanup(lan.doCleanups)
        lan.setUp()
        root = lan.shelf.parent
        self.desktop = lan.desktop
        origin = "http://127.0.0.1:8123"
        self.desktop.base_url = origin
        self.desktop.headers["origin"] = origin
        self.phone = lan.phone
        self.tablet = lan.client(lan.MOBILE, "192.168.1.6")
        self.calls = []
        client = httpx.AsyncClient(transport=httpx.MockTransport(self.respond), trust_env=False)
        self.addCleanup(lambda: asyncio.run(client.aclose()))
        for guard in (
            patch.multiple(lan.server.mimo_local, KEY_FILE=root / "key.json",
                           SAMPLES=root / "samples", _env_key=lambda: ""),
            patch.multiple(lan.server.mimo_tts, _gate=asyncio.Semaphore(lan.server.mimo_tts.MAX_CONCURRENT_REQUESTS),
                           RATE_FILE=root / "rate.json"),
            patch.object(lan.server, "HTTP_CLIENT", client),
        ):
            guard.start()
            self.addCleanup(guard.stop)
        self.set_key("test-desktop")
        self.directory = lan.pair().select_one(".resume-link")["data-progress-key"]
        pin = BeautifulSoup(lan.pc.get("/").text, "html.parser").select_one(".pin").text
        self.assertIn("读图", self.tablet.post("/pair", data={"code": pin}).text)

    def set_key(self, key):
        response = self.desktop.post("/api/tts/mimo/key", json={"api_key": key})
        self.assertEqual(response.json(), {"configured": bool(key)})

    def respond(self, request):
        key = request.headers["api-key"]
        body = json.loads(request.content)
        self.calls.append((key, body))
        if key == "test-revoked":
            return httpx.Response(401, text=key)
        if body["stream"]:
            chunks = AudioStream(event(b"ab", field="delta", reason=None), event(b"cd", field="delta"))
            return httpx.Response(200, stream=chunks, headers={"content-type": "text/event-stream"})
        return httpx.Response(200, json=completion(wav(b"abcd")))

    def speak(self, client, **options):
        return client.post("/api/tts/speak", json={"engine": "mimo", "text": "第一章", **options})

    def test_preset_audio_and_session_reset_across_devices(self):
        for client in (self.desktop, self.phone, self.tablet):
            response = self.speak(client, stream=True, voice="茉莉")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["content-type"], "audio/wav")
            self.assertEqual(response.headers["x-tts-streaming"], "1")
            self.assertEqual(response.content, wav(b"", rate=24000) + b"abcd")
            self.assertEqual(self.calls[-1][1]["audio"], {"format": "pcm16", "voice": "茉莉"})
        self.lan.pc.post("/reset")
        for client in (self.phone, self.tablet):
            self.assertEqual(self.speak(client, stream=True).status_code, 401)
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(self.speak(self.desktop).content, wav(b"abcd"))
        self.lan.pair()
        self.assertEqual(self.speak(self.phone).content, wav(b"abcd"))

    def test_lan_does_not_send_a_successful_end_of_stream_for_partial_audio(self):
        # 响应头发出后无法再更改状态码。浏览器只能凭 HTTP 正常结束与否判断能不能缓存。
        bodies = []

        async def capture(scope, receive, send):
            async def record(message):
                if message["type"] == "http.response.body":
                    bodies.append(message)
                await send(message)
            await self.lan.app(scope, receive, record)

        client = TestClient(capture, base_url=self.lan.MOBILE, client=("192.168.1.5", 50000),
                            headers={"origin": self.lan.MOBILE}, cookies=self.phone.cookies,
                            raise_server_exceptions=False)
        self.addCleanup(client.close)
        self.assertEqual(self.speak(client, stream=True).status_code, 200)
        self.assertFalse(bodies[-1].get("more_body"))
        bodies.clear()
        truncated = AudioStream(event(b"ab", field="delta", reason=None))
        upstream = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, stream=truncated)))
        self.addCleanup(lambda: asyncio.run(upstream.aclose()))
        with patch.object(self.lan.server, "HTTP_CLIENT", upstream):
            self.speak(client, stream=True)
        self.assertTrue(truncated.closed)
        self.assertEqual(bodies[0]["body"], wav(b"", rate=24000) + b"ab")
        self.assertTrue(all(part.get("more_body") for part in bodies))
        self.assertFalse(self.lan.server.mimo_tts._gate.locked())

    def test_key_changes_apply_without_pairing_again(self):
        self.assertEqual(self.speak(self.phone).status_code, 200)
        self.set_key("test-revoked")
        failed = self.speak(self.tablet, stream=True)
        self.assertEqual(failed.status_code, 502)
        self.assertEqual(failed.json()["detail"]["error_code"], "MIMO_AUTH_ERROR")
        self.assertNotIn("test-revoked", failed.text)
        self.set_key("test-replaced")
        self.assertEqual(self.speak(self.tablet, stream=True).status_code, 200)
        self.set_key("")
        self.assertEqual(self.speak(self.phone).json()["detail"]["error_code"], "MIMO_CONFIG_ERROR")
        self.assertEqual([key for key, _ in self.calls], ["test-desktop", "test-revoked", "test-replaced"])

    def test_desktop_and_lan_share_request_budget(self):
        tts = self.lan.server.mimo_tts
        with patch.object(tts, "REQUESTS_PER_MINUTE", 2), patch.object(tts, "time") as clock:
            # 第三次请求需等待电脑端最早的记录过期，再次预订后才能发送。
            clock.time.side_effect = [1000, 1059, 1059.99, 1060]
            self.assertEqual(self.speak(self.desktop).status_code, 200)
            # 局域网服务有自己的进程内信号量，与电脑端只共享磁盘上的计数。
            with patch.object(tts, "_gate", asyncio.Semaphore(tts.MAX_CONCURRENT_REQUESTS)):
                self.assertEqual(self.speak(self.phone, stream=True).status_code, 200)
                self.assertEqual(self.speak(self.tablet, stream=True).status_code, 200)
        self.assertEqual(len(self.calls), 3)
        saved = json.loads(tts.RATE_FILE.read_bytes())
        self.assertEqual(saved["calls"], [1059, 1060])
        self.assertNotIn("test-desktop", str(saved))
        self.assertNotIn("第一章", str(saved))

    def test_desktop_sample_and_design_use_buffered_audio_on_lan(self):
        sample = wav(b"\1\0" * 12)
        uploaded = self.desktop.post("/api/tts/mimo/samples", files={"file": ("声音.wav", sample)}).json()
        reader = self.tablet.get("/read/sample_data/0", params={"dir": self.directory})
        page = BeautifulSoup(reader.text, "html.parser")
        self.assertIsNone(page.select_one(
            "#mimo-file, #mimo-upload, #mimo-save-design, #mimo-original, #mimo-rename, #mimo-delete"))
        option = page.select_one('#mimo-sample option:not([value=""])')
        self.assertIsNotNone(option)
        self.assertEqual((option["value"], option.text), (uploaded["id"], uploaded["name"]))
        encoded = base64.b64encode(sample).decode()
        self.assertNotIn(encoded, reader.text)
        self.assertNotIn("test-desktop", reader.text)

        clone = self.speak(self.tablet, mode="clone", sample=option["value"], stream=True)
        design = self.speak(self.phone, mode="design", style="温暖", stream=True)
        for response in (clone, design):
            self.assertNotIn("x-tts-streaming", response.headers)
            self.assertEqual(response.content, wav(b"abcd", rate=24000))
        self.assertEqual(self.calls[0][1]["audio"]["voice"], "data:audio/wav;base64," + encoded)
        self.assertNotIn("voice", self.calls[1][1]["audio"])
        self.assertEqual(self.calls[1][1]["messages"][0]["content"], "温暖")
        self.assertEqual(self.speak(self.phone, mode="clone", sample="f" * 64).status_code, 400)
        self.assertEqual(len(self.calls), 2)

    def test_designed_voice_can_be_reused_on_lan_until_deleted_on_desktop(self):
        preview = self.speak(self.desktop, mode="design", style="舒缓的旁白")
        self.assertEqual(preview.status_code, 200)
        saved = self.desktop.post("/api/tts/mimo/samples", data={"name": "旁白"},
                                  files={"file": ("preview.wav", preview.content, "audio/wav")}).json()
        self.assertEqual(saved["name"], "旁白")
        path = "/api/tts/mimo/samples/" + saved["id"]

        def sample_options():
            reader = self.tablet.get("/read/sample_data/0", params={"dir": self.directory})
            self.assertEqual(reader.status_code, 200)
            page = BeautifulSoup(reader.text, "html.parser")
            return {o["value"]: o.text for o in page.select('#mimo-sample option:not([value=""])')}

        self.assertEqual(sample_options(), {saved["id"]: "旁白"})
        for action in ("audio", "rename", "delete"):
            denied = self.phone.post(f"{path}/{action}", json={"name": "覆盖"})
            self.assertEqual(denied.status_code, 404)
        renamed = self.desktop.post(path + "/rename", json={"name": "晚间旁白"})
        self.assertEqual(renamed.json(), {"id": saved["id"], "name": "晚间旁白"})
        self.assertEqual(self.desktop.post(path + "/audio").content, preview.content)
        self.assertEqual(sample_options(), {saved["id"]: "晚间旁白"})
        clone = self.speak(self.tablet, mode="clone", sample=saved["id"])
        self.assertEqual(clone.status_code, 200)
        encoded = base64.b64encode(preview.content).decode()
        self.assertEqual(self.calls[-1][1]["audio"]["voice"], "data:audio/wav;base64," + encoded)

        self.assertEqual(self.desktop.post(path + "/delete").json(), {"id": saved["id"]})
        self.assertEqual(sample_options(), {})
        self.assertEqual(self.speak(self.phone, mode="clone", sample=saved["id"]).status_code, 400)
        self.assertEqual(len(self.calls), 2)
