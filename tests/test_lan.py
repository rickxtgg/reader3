import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from bs4 import BeautifulSoup
from fastapi.testclient import TestClient

from tests.support import load_test_server


class LanTests(unittest.TestCase):
    PC = "http://127.0.0.1:8124"
    MOBILE = "http://192.168.1.3:8124"

    def setUp(self):
        server = self.server = load_test_server()
        import lan
        self.lan = lan
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.shelf = root / "private-shelf"
        book = self.shelf / "sample_data"
        (book / "images").mkdir(parents=True)
        (book / "images" / "map.png").write_bytes(b"map")
        server.write_json_atomic(book / "index.json", {"title": "读图", "chapters": 1})
        server.write_json_atomic(book / "book.json", {
            "metadata": {"title": "读图", "language": "zh"},
            "spine": [{"id": "one", "href": "one.xhtml", "title": "图", "order": 0,
                       "content": '<p>第一章</p><img src="images/map.png">', "text": "第一章"}],
            "images": {"map.png": "images/map.png"},
        })
        config = server._merge_config_defaults({"book_directories": [str(self.shelf)]})
        config["tts"]["saved_refs"] = [{"path": "private-ref.wav"}]
        config["tts"]["gptsovits"]["api_url"] = "http://private-service"
        patches = patch.multiple(server, CONFIG=config, _current_config=lambda: config,
                                 BOOKS_INDEX_FILE=str(root / "index.json"),
                                 TRASH_INDEX=str(root / "trash.json"), _book_cache=server.OrderedDict())
        patches.start()
        self.addCleanup(patches.stop)
        self.app = lan.create_app(lan.private_interface("192.168.1.3/24"))
        self.pc = self.client(self.PC, "127.0.0.1")
        self.phone = self.client(self.MOBILE, "192.168.1.5")

    def client(self, url, ip):
        client = TestClient(self.app, base_url=url, client=(ip, 50000), headers={"origin": url})
        self.addCleanup(client.close)
        return client

    def pair(self):
        admin = BeautifulSoup(self.pc.get("/").text, "html.parser")
        pin = admin.select_one(".pin").text
        self.assertRegex(pin, r"^\d{6}$")
        response = self.phone.post("/pair", data={"code": pin})
        self.assertEqual(response.history[0].status_code, 303)
        self.assertIn("httponly", response.history[0].headers["set-cookie"].lower())
        self.assertIn("samesite=strict", response.history[0].headers["set-cookie"].lower())
        self.assertEqual(response.status_code, 200)
        return BeautifulSoup(response.text, "html.parser")

    def test_unsigned_visitors_only_get_pair_form(self):
        page = self.phone.get("/")
        self.assertIn('action="/pair"', page.text)
        self.assertNotIn("读图", page.text)
        self.assertNotIn('class="pin"', page.text)
        self.assertNotIn("data:image/svg+xml", page.text)
        self.assertEqual(self.phone.get("/read/sample_data/0").url.path, "/")
        self.assertEqual(self.phone.get("/api/progress").status_code, 401)
        self.assertEqual(self.phone.get("/api/tts/speak").status_code, 401)
        self.assertEqual(self.phone.get("/static/css/pair.css").status_code, 200)

    def test_addresses_and_origin(self):
        self.assertEqual(self.client(self.PC, "192.168.1.5").get("/").status_code, 403)
        self.assertEqual(self.client(self.MOBILE, "192.168.2.5").get("/").status_code, 403)
        self.assertEqual(self.phone.get("/", headers={"Host": "localhost:8124"}).status_code, 403)
        self.assertEqual(self.pc.post("/reset", headers={"origin": self.MOBILE}).status_code, 403)
        self.assertEqual(self.phone.post("/pair", headers={"origin": "null"}).status_code, 403)
        with self.assertRaises(ValueError):
            self.lan.private_interface("0.0.0.0/0")

    def test_pairing_qr_and_logout(self):
        with patch.object(self.lan.segno, "make_qr", wraps=self.lan.segno.make_qr) as qr:
            response = self.pc.get("/")
            self.assertIn("data:image/svg+xml", response.text)
            url, token = qr.call_args.args[0].split("#")
            self.assertEqual(url, self.MOBILE + "/")
            self.assertRegex(token, r"^[A-Za-z0-9_-]{20,64}$")
        paired = self.phone.post("/pair", data={"code": token})
        self.assertIn("读图", paired.text)
        self.assertIn("已配对 1 台", self.pc.get("/").text)
        self.assertIn('action="/pair"', self.phone.post("/logout").text)
        self.assertIn("已配对 0 台", self.pc.get("/").text)

    def test_expiry_and_failed_attempts(self):
        with patch.object(self.lan.time, "monotonic", return_value=10) as clock:
            pairing = self.lan.Pairing()
            token = pairing.token
            for _ in range(5):
                self.assertIn("不正确", pairing.accept("a", "wrong"))
            self.assertIn("过多", pairing.accept("a", pairing.pin))
            self.assertIsNone(pairing.accept("b", pairing.pin))
            clock.return_value += 61
            self.assertIsNone(pairing.accept("a", token))
            pairing.sessions["session"] = clock.return_value + self.lan.LIFETIME
            clock.return_value += 300
            self.assertIn("过期", pairing.accept("a", token))
            self.assertIn("session", pairing.sessions)
            clock.return_value += self.lan.LIFETIME
            pairing.refresh()
            self.assertFalse(pairing.sessions)

    def test_only_pc_can_manage_sharing(self):
        self.pair()
        for url in ["/api/config", "/api/import/jobs", "/api/tts/refs", "/api/tts/cache"]:
            self.assertEqual(self.phone.get(url).status_code, 404)
        self.app.state.runner = SimpleNamespace(should_exit=False)
        self.assertEqual(self.phone.post("/stop").status_code, 404)
        self.assertEqual(self.phone.post("/reset").status_code, 404)
        self.assertFalse(self.app.state.runner.should_exit)
        self.assertIn("已配对 0 台", self.pc.post("/reset").text)
        self.assertEqual(self.phone.get("/api/progress").status_code, 401)
        self.assertEqual(self.pc.post("/stop").status_code, 200)
        self.assertTrue(self.app.state.runner.should_exit)

    def test_books_and_images_use_public_ids(self):
        shelf = self.pair()
        self.assertNotIn("private-shelf", str(shelf))
        self.assertNotIn("导入书籍", str(shelf))
        link = shelf.select_one(".resume-link")
        self.assertIn('action="/logout"', str(shelf))
        page = self.phone.get(link["href"])
        self.assertEqual(page.status_code, 200)
        for name in ["private-shelf", "private-ref.wav", "private-service"]:
            self.assertNotIn(name, page.text)
        body = BeautifulSoup(page.text, "html.parser").select_one("#book-content")
        self.assertIn("第一章", body.text)
        self.assertEqual(self.phone.get(body.img["src"]).content, b"map")
        self.assertEqual(self.phone.get("/read/sample_data/0", params={"dir": str(self.shelf)}).status_code, 404)
        self.assertEqual(self.phone.get("/read/sample_data/1", params={"dir": link["data-progress-key"]}).status_code, 404)

    def test_progress_translates_public_ids_and_checks_version(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        params = dict(book_id="sample_data", directory=key, progress_key=key)
        real_key = self.server._progress_storage_key("sample_data", str(self.shelf))
        with patch.object(self.server, "get_reading_progress", return_value={"chapter_index": 0}) as read:
            self.assertEqual(self.phone.get("/api/progress", params=params).json(), {"chapter_index": 0})
            read.assert_called_once_with("sample_data", str(self.shelf), real_key)
        params.update(chapter_index=0, paragraph_index=1, chapter_href="one.xhtml")
        with patch.object(self.server, "set_reading_progress") as save:
            self.assertEqual(self.phone.post("/api/progress", json=params).status_code, 200)
            self.assertEqual(self.phone.post("/api/progress", json={**params, "progress_key": "old"}).status_code, 409)
            self.assertEqual(self.phone.post("/api/progress", json={**params, "chapter_href": "old"}).status_code, 409)
            save.assert_called_once_with("sample_data", 0, 1, str(self.shelf), "one.xhtml", storage_key=real_key)

    def test_tts_uses_pc_audio_and_service_config(self):
        self.pair()
        speak = AsyncMock(return_value=self.lan.Response(b"sound", media_type="audio/wav"))
        with patch.dict(self.server.TTS_HANDLERS, {"gptsovits": speak}):
            params = dict(text="测试", engine="gptsovits", speed_factor=1.2,
                          api_url="http://other", ref_audio_path="other.wav")
            self.assertEqual(self.phone.get("/api/tts/speak", params=params).content, b"sound")
            speak.assert_awaited_once_with("测试", self.server.CONFIG["tts"], speed_factor=1.2, media_type="wav")
            speak.side_effect = self.lan.HTTPException(500, "private-service")
            error = self.phone.get("/api/tts/speak", params=params)
            self.assertEqual(error.status_code, 502)
            self.assertNotIn("private-service", error.text)
