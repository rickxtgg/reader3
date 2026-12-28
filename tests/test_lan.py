import json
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
                                 READING_POSITIONS_FILE=root / "reading_positions.json",
                                 TRASH_INDEX=str(root / "trash.json"), _book_cache=server.OrderedDict())
        patches.start()
        self.addCleanup(patches.stop)
        annotations = patch.object(server.reading_tools, "ANNOTATIONS_FILE", root / "annotations.json")
        annotations.start()
        self.addCleanup(annotations.stop)
        self.app = lan.create_app(lan.private_interface("192.168.1.3/24"))
        self.pc = self.client(self.PC, "127.0.0.1")
        self.phone = self.client(self.MOBILE, "192.168.1.5")
        self.desktop = TestClient(server.app)
        self.addCleanup(self.desktop.close)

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
        self.assertEqual(self.phone.get("/api/reading-position").status_code, 401)
        self.assertEqual(self.phone.post("/api/reading-position", json={}).status_code, 401)
        for action in ("book/search", "annotations/list", "annotations/create", "annotations/edit", "annotations/remove"):
            self.assertEqual(self.phone.post("/api/" + action, json={}).status_code, 401)
            self.assertEqual(self.pc.post("/api/" + action, json={}).status_code, 404)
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

    def test_mimo_paired_speech_uses_only_desktop_credentials(self):
        data = {"engine": "mimo", "text": "测试", "voice": "茉莉", "style": "自然"}
        self.assertEqual(self.phone.post("/api/tts/speak", json=data).status_code, 401)
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        for path in ("key", "samples"):
            self.assertEqual(self.phone.post("/api/tts/mimo/" + path, json={}).status_code, 404)
        response = self.lan.Response(b"sample", media_type="audio/wav")
        with patch.object(self.server.mimo_local, "api_key", return_value="private-cloud-key"), \
                patch.object(self.server.mimo_tts, "synthesize", AsyncMock(return_value=response)) as speak:
            for client, directory in [(self.desktop, str(self.shelf)), (self.phone, key)]:
                html = client.get("/read/sample_data/0", params={"dir": directory}).text
                self.assertNotIn("private-cloud-key", html)
                self.assertEqual('id="mimo-key"' in html, client is self.desktop and not self.server.mimo_local._env_key())
                self.assertIn('id="mimo-voice"', html)
                self.assertNotIn('id="edge-voice"', html)
            self.assertEqual(self.phone.post("/api/tts/speak", json=data).content, b"sample")
            self.assertEqual(speak.await_args.kwargs["api_key"], "private-cloud-key")
            self.assertEqual(speak.await_args.kwargs["voice"], "茉莉")
            self.assertEqual(self.phone.post("/api/tts/speak", json={**data, "api_url": "other"}).status_code, 422)
            self.assertEqual(speak.await_count, 1)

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

    def tool_refs(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        directory = str(self.shelf)
        desktop = dict(book_id="sample_data", directory=directory,
                       progress_key=self.server._progress_storage_key("sample_data", directory))
        mobile = dict(book_id="sample_data", directory=key, progress_key=key)
        return desktop, mobile

    def tool(self, client, action, ref, **data):
        response = client.post("/api/" + action, json={**ref, **data})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["content-type"], "application/json")
        if client is self.phone or action in {"book/search", "annotations/list"}:
            self.assertEqual(response.headers["cache-control"], "no-store")
        if client is self.phone:
            for private in ("private-shelf", "private-ref.wav", "private-service"):
                self.assertNotIn(private, response.text)
        return response.json()

    def test_reader_tools_available_on_desktop_and_paired_devices(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        for client, directory in [(self.desktop, str(self.shelf)), (self.phone, key)]:
            page = client.get("/read/sample_data/0", params={"dir": directory})
            html = BeautifulSoup(page.text, "html.parser")
            self.assertEqual([btn["data-view"] for btn in html.select("#reading-tools [data-view]")],
                             ["search", "bookmark", "highlight"])
            self.assertEqual([radio["value"] for radio in html.select("#mark-editor [name=color]")],
                             ["yellow", "green", "blue", "pink"])
            self.assertIn("已配对设备", html.select_one("#study-sharing").get_text())
            self.assertIsNotNone(html.select_one("#note-paragraph"))
            self.assertIsNotNone(html.select_one("#selection-tools #highlight-text"))
            self.assertIsNone(html.select_one("#book-content dialog"))
            scripts = [s["src"].split("?")[0] for s in html.select("script[src]")]
            self.assertLess(scripts.index("/static/js/text-anchors.js"), scripts.index("/static/js/reading-tools.js"))
            for asset in ("js/text-anchors.js", "js/reading-tools.js", "css/reading-tools.css"):
                url = self.server.asset_url(asset)
                self.assertIn(url, page.text)
                self.assertEqual(client.get(url).status_code, 200)

    def test_listening_controls_are_shared_but_disk_policy_stays_on_desktop(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        for client, directory in [(self.desktop, str(self.shelf)), (self.phone, key)]:
            page = client.get("/read/sample_data/0", params={"dir": directory})
            html = BeautifulSoup(page.text, "html.parser")
            for control in ("speech-prev", "speech-next", "sleep-btn", "sleep-menu", "tts-follow"):
                self.assertIsNotNone(html.find(id=control))
            for asset in ("js/listening.js", "css/listening.css"):
                url = self.server.asset_url(asset)
                self.assertIn(url, page.text)
                self.assertEqual(client.get(url).status_code, 200)
            self.assertEqual(bool(html.find(id="disk-cache")), client is self.desktop)
            self.assertEqual("/js/disk-cache.js" in page.text, client is self.desktop)
        self.assertEqual(self.phone.get("/api/tts/cache/stats").status_code, 404)
        for action in ("preview", "apply"):
            self.assertEqual(self.phone.post("/api/tts/cache/" + action, json={}).status_code, 404)

    def test_large_library_respects_gzip_negotiation_on_both_services(self):
        self.pair()
        book = self.server.scan_all_books()[0]
        books = [{**book, "id": f"sample_{i}_data", "progress_key": str(i)} for i in range(50)]
        with patch.object(self.server, "scan_all_books", return_value=books):
            for client in (self.desktop, self.phone):
                for encoding in ("identity", "gzip;q=0", "br, gzip"):
                    page = client.get("/", headers={"Accept-Encoding": encoding})
                    self.assertEqual(page.status_code, 200)
                    self.assertIn("no-store", page.headers["cache-control"])
                    self.assertIn("accept-encoding", page.headers["vary"].lower())
                    self.assertEqual(page.headers.get("content-encoding"), "gzip" if encoding == "br, gzip" else None)
                    self.assertEqual(len(BeautifulSoup(page.text, "html.parser").select(".resume-link")), 50)

    def test_book_search_returns_same_order_and_offset_on_both_endpoints(self):
        path = self.shelf / "sample_data" / "book.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["spine"].append(dict(id="two", href="two.xhtml", title="第二节", order=1,
                                  content="<p>重读第<em>一</em>章</p>", text="重读第 一 章"))
        self.server.write_json_atomic(path, data)
        desktop, mobile = self.tool_refs()
        for client, ref in [(self.desktop, desktop), (self.phone, mobile)]:
            result = self.tool(client, "book/search", ref, query="第一章", offset=1)
            self.assertEqual(result, {"total": 2, "results": [{
                "chapter_index": 1, "chapter_title": "第二节", "before": "重读",
                "match": "第 一 章", "after": "", "occurrence": 0,
            }]})
            for extra in [dict(query=" \t"), dict(offset=-1), dict(query="文" * 101), dict(path=str(path))]:
                body = {**ref, "query": "第一章", **extra}
                self.assertEqual(client.post("/api/book/search", json=body).status_code, 422)
        self.phone.post("/logout")
        self.assertEqual(self.phone.post("/api/book/search", json={**mobile, "query": "图"}).status_code, 401)
        self.assertEqual(self.phone.post("/api/annotations/list", json=mobile).status_code, 401)

    def test_shared_bookmarks_and_highlights_keep_notes_as_data_and_reject_stale_updates(self):
        desktop, mobile = self.tool_refs()
        anchor = dict(chapter_index=0, chapter_href="one.xhtml", quote="第一章", start=0, end=3)
        bookmark = self.tool(self.desktop, "annotations/create", desktop, kind="bookmark", **anchor)
        note = '原文 <em>第一章</em> & "图例"'
        mark = self.tool(self.phone, "annotations/create", mobile, kind="highlight", note=note, **anchor)
        self.assertEqual(mark["note"], note)
        self.assertNotEqual(mark["id"], bookmark["id"])
        self.assertEqual(self.tool(self.phone, "annotations/list", mobile)["items"], [mark, bookmark])
        self.assertEqual(self.tool(self.desktop, "annotations/list", desktop, chapter_index=0)["items"], [mark])
        self.assertEqual(self.tool(self.phone, "annotations/list", mobile, chapter_index=1)["items"], [])
        page = self.phone.get("/read/sample_data/0", params={"dir": mobile["directory"]})
        self.assertEqual(page.status_code, 200)
        self.assertNotIn("图例", page.text)

        identity = dict(id=mark["id"], version=mark["version"])
        updated = self.tool(self.desktop, "annotations/edit", desktop, **identity, color="green", note="新版")
        self.assertEqual((updated["version"], updated["note"], updated["color"]), (2, "新版", "green"))
        for action, fields in [("edit", dict(color="blue", note="旧版")), ("remove", {})]:
            body = {**mobile, **identity, **fields}
            self.assertEqual(self.phone.post("/api/annotations/" + action, json=body).status_code, 409)
        self.assertEqual(self.tool(self.phone, "annotations/list", mobile)["items"], [updated, bookmark])
        self.tool(self.phone, "annotations/remove", mobile, id=mark["id"], version=updated["version"])
        self.assertEqual(self.tool(self.desktop, "annotations/list", desktop)["items"], [bookmark])

    def test_notebook_observes_pc_directory_removal_before_mobile_shelf_refresh(self):
        desktop, _ = self.tool_refs()
        self.tool(self.desktop, "annotations/create", desktop, kind="bookmark",
                  chapter_index=0, chapter_href="one.xhtml", quote="第一章", start=0, end=3)
        self.assertEqual(self.tool(self.phone, "annotations/notebook", {})["total"], 1)

        # 模拟另一进程更改配置，局域网服务尚未再次打开书架。
        def reload_config():
            self.server.CONFIG = {**self.server.CONFIG, "book_directories": []}
            return self.server.CONFIG

        with patch.object(self.server, "_current_config", reload_config):
            snapshot = self.tool(self.phone, "annotations/notebook", {}, export=True)
        self.assertEqual(snapshot["books"], [])
        self.assertEqual(snapshot["items"], [])

    def test_same_name_copies_isolate_search_and_annotations_and_reject_private_paths(self):
        desktop, mobile = self.tool_refs()
        anchor = dict(kind="highlight", chapter_index=0, chapter_href="one.xhtml", quote="第一章", start=0, end=3)
        mark = self.tool(self.desktop, "annotations/create", desktop, **anchor)
        copy = self.shelf.parent / "private-copy" / "sample_data"
        copy.mkdir(parents=True)
        data = json.loads((self.shelf / "sample_data" / "book.json").read_text(encoding="utf-8"))
        data["spine"][0].update(content="<p>副本</p>", text="副本")
        self.server.write_json_atomic(copy / "book.json", data)
        self.server.write_json_atomic(copy / "index.json", {"title": "读图", "chapters": 1})
        self.server.CONFIG["book_directories"].append(str(copy.parent))
        keys = {link["data-progress-key"] for link in self.pair().select(".resume-link")}
        keys.remove(mobile["directory"])
        other_key, = keys
        other = dict(book_id="sample_data", directory=other_key, progress_key=other_key)
        self.assertEqual(self.tool(self.phone, "book/search", mobile, query="第一章")["total"], 1)
        self.assertEqual(self.tool(self.phone, "book/search", other, query="第一章")["total"], 0)
        self.assertEqual(self.tool(self.phone, "book/search", other, query="副本")["total"], 1)
        self.assertEqual(self.tool(self.phone, "annotations/list", other)["items"], [])
        wrong_copy = {**other, "id": mark["id"], "version": mark["version"]}
        self.assertEqual(self.phone.post("/api/annotations/remove", json=wrong_copy).status_code, 404)
        for action, fields in [("book/search", dict(query="第一章")), ("annotations/list", {})]:
            for changes, status in [(dict(directory=str(self.shelf), progress_key=str(self.shelf)), 404),
                                    (dict(progress_key=other_key), 409), (dict(book_id="../sample_data"), 404)]:
                response = self.phone.post("/api/" + action, json={**mobile, **fields, **changes})
                self.assertEqual(response.status_code, status)
                self.assertNotIn("private-shelf", response.text)
        for extra in [dict(id=mark["id"]), dict(chapter_title="伪造"), dict(color="url(test)"), dict(end=8)]:
            body = {**mobile, **anchor, **extra}
            self.assertEqual(self.phone.post("/api/annotations/create", json=body).status_code, 422)
        self.assertEqual(self.tool(self.phone, "annotations/list", mobile)["items"], [mark])

    def test_annotations_follow_chapter_reordering_and_reject_replaced_book(self):
        desktop, mobile = self.tool_refs()
        anchor = dict(kind="highlight", chapter_index=0, chapter_href="one.xhtml", quote="第一章", start=0, end=3)
        mark = self.tool(self.phone, "annotations/create", mobile, note="旧记录", **anchor)
        path = self.shelf / "sample_data" / "book.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["spine"].insert(0, {**data["spine"][0], "href": "intro.xhtml", "id": "intro"})
        self.server.write_json_atomic(path, data)
        self.assertEqual(self.tool(self.desktop, "annotations/list", desktop, chapter_index=0)["items"], [])
        moved, = self.tool(self.phone, "annotations/list", mobile, chapter_index=1)["items"]
        self.assertEqual(moved["id"], mark["id"])
        data["spine"].pop()
        self.server.write_json_atomic(path, data)
        missing, = self.tool(self.desktop, "annotations/list", desktop)["items"]
        self.assertIsNone(missing["chapter_index"])
        self.assertEqual(missing["note"], "旧记录")
        self.assertEqual(self.phone.post("/api/annotations/create", json={**mobile, **anchor}).status_code, 409)
        self.server.write_json_atomic(path.with_name("index.json"),
                                      {"title": "读图", "chapters": 1, "progress_id": "c" * 32})
        for client, ref in [(self.desktop, desktop), (self.phone, mobile)]:
            self.assertEqual(client.post("/api/annotations/list", json=ref).status_code, 409)
            self.assertEqual(client.post("/api/book/search", json={**ref, "query": "第一章"}).status_code, 409)
        _, replacement = self.tool_refs()
        self.assertEqual(self.tool(self.phone, "annotations/list", replacement)["items"], [])

    def position(self, mobile=None, **changes):
        directory = str(self.shelf)
        key = self.server._progress_storage_key("sample_data", directory)
        row = dict(book_id="sample_data", directory=mobile or directory, progress_key=mobile or key,
                   chapter_index=0, chapter_href="one.xhtml", paragraph_index=0,
                   device_id=("b" if mobile else "a") * 32, device_type="phone" if mobile else "desktop",
                   offset=0.25, scroll=0.4, read_at=1000)
        row.update(changes)
        return row

    def positions(self, client, device):
        response = client.get("/api/reading-position", params={"device_id": device * 32})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        return response.json()["positions"]

    def test_cross_device_reading_round_trip_leaves_audio_and_local_history_independent(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        update = self.position()
        with patch.object(self.server, "set_reading_progress") as speech:
            self.assertEqual(self.desktop.post("/api/reading-position", json=update).status_code, 200)
            self.assertEqual(self.positions(self.desktop, "a"), [])
            shared, = self.positions(self.phone, "b")
            self.assertEqual(shared["device_type"], "desktop")
            self.assertEqual(shared["progress_key"], key)
            self.assertNotIn("private-shelf", json.dumps(shared))
            self.assertNotIn("device_id", shared)
            self.assertNotIn("chapter_href", shared)
            response = self.phone.get("/read/sample_data/0", params={"dir": key, "handoff": shared["record_id"]})
            self.assertNotIn("private-shelf", response.text)
            main = BeautifulSoup(response.text, "html.parser").select_one("#main")
            anchor = json.loads(main["data-handoff"])
            self.assertEqual((anchor["paragraph_index"], anchor["offset"], anchor["scroll"]), (0, 0.25, 0.4))
            self.assertNotIn("device_id", anchor)
            self.assertEqual(self.phone.post("/api/reading-position", json=self.position(key, scroll=0.85)).status_code, 200)
            remote, = self.positions(self.desktop, "a")
            self.assertEqual(remote["device_type"], "phone")
            self.assertEqual(remote["progress_key"], update["progress_key"])
            self.assertEqual(self.positions(self.phone, "b"), [shared])
            response = self.desktop.get("/read/sample_data/0", params={"dir": str(self.shelf), "handoff": remote["record_id"]})
            main = BeautifulSoup(response.text, "html.parser").select_one("#main")
            self.assertEqual(json.loads(main["data-handoff"])["scroll"], 0.85)
            speech.assert_not_called()
        self.assertNotIn("第一章", self.server.READING_POSITIONS_FILE.read_text(encoding="utf-8"))

    def test_reading_position_validates_copy_device_chapter_and_ranges(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        for fields in [dict(progress_key="other"), dict(chapter_href="old.xhtml")]:
            for client, directory in [(self.desktop, None), (self.phone, key)]:
                resp = client.post("/api/reading-position", json=self.position(directory, **fields))
                self.assertEqual(resp.status_code, 409)
        self.assertEqual(self.phone.post("/api/reading-position", json=self.position(str(self.shelf))).status_code, 404)
        for fields in [dict(scroll=1.1), dict(offset=-1), dict(paragraph_index=-1),
                       dict(device_id="123"), dict(device_type="unknown"), dict(text="body")]:
            self.assertEqual(self.phone.post("/api/reading-position", json=self.position(key, **fields)).status_code, 422)
        self.assertEqual(self.positions(self.phone, "b"), [])
        self.assertFalse(self.server.READING_POSITIONS_FILE.exists())

    def test_older_tab_cannot_rewind_handoff_and_changed_chapter_is_resolved_by_href(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        for when, offset in [(5000, 0.8), (4000, 0.1)]:
            self.desktop.post("/api/reading-position", json=self.position(read_at=when, offset=offset))
        entry, = self.positions(self.phone, "b")
        path = self.shelf / "sample_data" / "book.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["spine"].insert(0, {**data["spine"][0], "href": "intro.xhtml", "id": "intro"})
        self.server.write_json_atomic(path, data)
        params = {"dir": key, "handoff": entry["record_id"]}
        response = self.phone.get("/read/sample_data/0", params=params)
        self.assertEqual(response.url.path, "/read/sample_data/1")
        main = BeautifulSoup(response.text, "html.parser").select_one("#main")
        record = json.loads(main["data-handoff"])
        self.assertEqual((record["chapter_index"], record["offset"]), (1, 0.8))
        self.pair()
        self.assertEqual(self.positions(self.phone, "b")[0]["chapter_index"], 1)
        data["spine"].pop()
        self.server.write_json_atomic(path, data)
        self.assertEqual(self.positions(self.phone, "b"), [])
        self.assertNotIn("data-handoff=", self.phone.get("/read/sample_data/0", params=params).text)

    def test_warm_handoffs_notice_book_changes_without_another_shelf_request(self):
        self.pair()
        self.desktop.get("/")
        self.assertEqual(self.desktop.post("/api/reading-position", json=self.position()).status_code, 200)
        clients = (self.desktop, self.phone)
        with patch.object(self.server, "load_book_cached", wraps=self.server.load_book_cached) as load:
            for client in clients:
                self.assertEqual(self.positions(client, "b")[0]["chapter_index"], 0)
            load.assert_not_called()
        path = self.shelf / "sample_data" / "book.json"
        data = json.loads(path.read_bytes())
        data["spine"].insert(0, {**data["spine"][0], "id": "new", "href": "new.xhtml"})
        self.server.write_json_atomic(path, data)
        for client in clients:
            with self.subTest(service=client.base_url):
                self.assertEqual(self.positions(client, "b")[0]["chapter_index"], 1)
        data["spine"].pop()
        self.server.write_json_atomic(path, data)
        for client in clients:
            self.assertEqual(self.positions(client, "b"), [])

    def test_warm_handoffs_drop_an_unlisted_or_replaced_copy(self):
        self.pair()
        self.desktop.get("/")
        self.assertEqual(self.desktop.post("/api/reading-position", json=self.position()).status_code, 200)
        folder = self.shelf / "sample_data"
        self.server.write_json_atomic(folder / "index.json", {"title": "新版", "chapters": 1, "progress_id": "c" * 32})
        for client in (self.desktop, self.phone):
            with self.subTest(service=client.base_url):
                self.assertEqual(self.positions(client, "b"), [])
        (folder / "index.json").unlink()
        for client in (self.desktop, self.phone):
            self.assertEqual(self.positions(client, "b"), [])

    def test_reading_positions_keep_one_latest_record_per_browser_and_bound_history(self):
        limit = self.server.reading_positions.MAX_DEVICES
        for i in range(limit + 1):
            body = self.position(device_id=f"{i:032x}")
            self.assertEqual(self.desktop.post("/api/reading-position", json=body).status_code, 200)
        newest, = self.positions(self.desktop, "f")
        body.update(scroll=0.75, read_at=2000)
        self.assertEqual(self.desktop.post("/api/reading-position", json=body).status_code, 200)
        path = self.server.READING_POSITIONS_FILE
        rows, = json.loads(path.read_text(encoding="utf-8")).values()
        self.assertEqual([row["device_id"] for row in rows], [f"{i:032x}" for i in range(limit, 0, -1)])
        self.assertEqual(rows[0]["record_id"], newest["record_id"])
        self.assertEqual(rows[0]["scroll"], 0.75)

    def test_damaged_handoff_file_is_preserved_and_normal_reading_still_works(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        path = self.server.READING_POSITIONS_FILE
        path.write_bytes(b'{"partial":')
        self.assertEqual(self.desktop.post("/api/reading-position", json=self.position()).status_code, 503)
        response = self.phone.get("/api/reading-position", params={"device_id": "b" * 32})
        self.assertEqual(response.status_code, 503)
        self.assertEqual(path.read_bytes(), b'{"partial":')
        self.assertEqual(self.phone.get("/read/sample_data/0", params={"dir": key}).status_code, 200)

    def test_cache_only_versioned_assets_and_preload_only_chapter_content(self):
        key = self.pair().select_one(".resume-link")["data-progress-key"]
        for client, directory in [(self.desktop, str(self.shelf)), (self.phone, key)]:
            page = client.get("/read/sample_data/0", params={"dir": directory})
            self.assertEqual(page.headers["cache-control"], "no-store")
            scripts = BeautifulSoup(page.text, "html.parser").select("script[src]")
            url = next(tag["src"] for tag in scripts if "/reader.js?" in tag["src"])
            script = client.get(url, headers={"accept-encoding": "gzip"})
            self.assertIn("immutable", script.headers["cache-control"])
            self.assertEqual(script.headers["content-encoding"], "gzip")
            self.assertNotIn("immutable", client.get(url + "stale").headers.get("cache-control", ""))
            self.assertIn("function ttsPlay(", script.text)
            self.assertNotIn("function ttsPlay(", page.text)
            fragment = client.get("/read/sample_data/0", params={"dir": directory, "fragment": "1"})
            self.assertEqual(fragment.headers["cache-control"], "no-store")
            self.assertIn("sandbox", fragment.headers["content-security-policy"])
            self.assertIn('<div id="book-content">', fragment.text)
            self.assertIn("第一章", fragment.text)
            self.assertNotIn("data-tts-config", fragment.text)
            self.assertNotIn("<script", fragment.text)
            self.assertLess(len(fragment.content), len(page.content) / 10)
