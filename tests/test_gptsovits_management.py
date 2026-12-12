import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from tests.support import load_test_server


class GPTManagementTests(unittest.TestCase):
    def setUp(self):
        self.server = load_test_server()
        self.client = TestClient(self.server.app)
        self.addCleanup(self.client.close)
        self.calls = []

        def upstream(request):
            self.calls.append(request)
            if isinstance(self.reply, Exception):
                raise self.reply
            return self.reply

        self.reply = httpx.Response(200, json={"message": "success"})
        proxy = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
        self.addCleanup(lambda: asyncio.run(proxy.aclose()))
        http = patch.object(self.server, "HTTP_CLIENT", proxy)
        http.start()
        self.addCleanup(http.stop)

    def command(self, endpoint="set_gpt_weights", **params):
        query = {"api_url": "http://speech.test/forwarded/"}
        if endpoint == "control":
            query["command"] = "restart"
        else:
            query["weights_path"] = '"weights/a #1.ckpt"'
        return self.client.get("/api/gptsovits/" + endpoint, params={**query, **params})

    def test_acknowledgements_and_paths_with_proxy_prefix(self):
        for endpoint, response in (
            ("set_gpt_weights", httpx.Response(200, json={"message": "success"})),
            ("set_sovits_weights", httpx.Response(200, text="success")),
            ("control", httpx.Response(204)),
        ):
            with self.subTest(endpoint=endpoint):
                self.reply = response
                result = self.command(endpoint)
                self.assertEqual(result.status_code, 200, result.text)
                self.assertTrue(result.json()["success"])
                url = self.calls[-1].url
                self.assertEqual(url.path, "/forwarded/" + endpoint)
                if endpoint != "control":
                    self.assertEqual(url.params["weights_path"], "weights/a #1.ckpt")

    def test_unconfirmed_command_does_not_report_success(self):
        for endpoint in ("set_gpt_weights", "set_sovits_weights", "control"):
            for response in (
                httpx.Response(200, json={"success": False, "message": "busy"}),
                httpx.Response(200, json={"message": "failed"}),
                httpx.Response(200, html="<h1>Wrong upstream</h1>"),
            ):
                with self.subTest(endpoint=endpoint, response=response.text):
                    self.reply = response
                    self.assertEqual(self.command(endpoint).status_code, 502)

    def test_transport_errors_and_model_error_details(self):
        for response, expected in (
            (httpx.ReadTimeout("wait"), 504),
            (httpx.ConnectError("offline"), 503),
            (httpx.RemoteProtocolError("disconnected"), 502),
        ):
            self.reply = response
            self.assertEqual(self.command().status_code, expected)
        self.reply = httpx.Response(400, json={"message": "load failed", "Exception": "file missing"})
        result = self.command("set_sovits_weights")
        self.assertEqual(result.status_code, 400)
        self.assertIn("file missing", result.json()["detail"])

    def test_invalid_command_or_missing_path_stays_local(self):
        self.assertEqual(self.command("control", command="other").status_code, 400)
        self.assertEqual(self.command(weights_path="  ").status_code, 400)
        self.assertEqual(self.command(api_url="  ").status_code, 400)
        self.assertEqual(self.calls, [])

    def test_scan_only_lists_files_and_reports_invalid_roots(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for folder, name in (("GPT_weights_v2", "a.CKPT"), ("SoVITS_weights", "b.Pth")):
                (root / folder).mkdir()
                (root / folder / name).touch()
                (root / folder / ("dir" + name.lower())).mkdir()
            url = "/api/gptsovits/models"
            result = self.client.get(url, params={"model_dir": str(root)}).json()
            self.assertEqual([item["path"] for item in result["gpt_models"]], ["GPT_weights_v2/a.CKPT"])
            self.assertEqual([item["path"] for item in result["sovits_models"]], ["SoVITS_weights/b.Pth"])
            missing = self.client.get(url, params={"model_dir": str(root / "missing")})
            self.assertEqual(missing.status_code, 400)
