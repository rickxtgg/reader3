import asyncio
import importlib.util
import json
import os
from pathlib import Path
import queue
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
from starlette.requests import ClientDisconnect


ROOT = Path(__file__).resolve().parents[1]


class TTSAPIContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp_dir = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp_dir.cleanup)
        cls.ref_audio = Path(temp_dir.name, "reference.wav")
        cls.ref_audio.touch()
        cls.index_engine = Mock()
        cls.index_engine.infer_with_project.side_effect = lambda **kwargs: kwargs
        cls.gpt_engine = Mock()
        cls.gpt_engine.run.side_effect = lambda req: iter([(32000, memoryview(b"pcm"))])
        modules = {
            "indextts.infer_v2_streaming": SimpleNamespace(
                IndexTTS2Streaming=lambda **kwargs: cls.index_engine,
                ProjectManager=Mock(),
            ),
            "GPT_SoVITS.TTS_infer_pack.TTS": SimpleNamespace(
                TTS=lambda cfg: cls.gpt_engine,
                TTS_Config=lambda path: SimpleNamespace(languages=["zh", "en"], version="v2"),
            ),
            "GPT_SoVITS.TTS_infer_pack.text_segmentation_method": SimpleNamespace(
                get_method_names=lambda: ["cut0", "cut5"],
            ),
            "tools.i18n.i18n": SimpleNamespace(I18nAuto=Mock()),
            "numpy": SimpleNamespace(ndarray=object),
            "soundfile": SimpleNamespace(),
        }
        original_dir = Path.cwd()
        try:
            os.chdir(temp_dir.name)
            with (patch.dict(sys.modules, modules), patch.object(sys, "argv", ["tts"]),
                  patch.object(sys, "path", sys.path.copy()), patch("logging.basicConfig"),
                  patch("logging.FileHandler")):
                for name in ("api", "api_v2"):
                    spec = importlib.util.spec_from_file_location(name, ROOT / f"{name}.py")
                    module = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(module)
                    setattr(cls, name, module)
        finally:
            os.chdir(original_dir)
        cls.index = TestClient(cls.api.app)
        cls.gpt = TestClient(cls.api_v2.APP)
        cls.addClassCleanup(cls.index.close)
        cls.addClassCleanup(cls.gpt.close)

    def test_independent_requests_get_separate_project_directories(self):
        payload = {"text": "test", "spk_audio_prompt": str(self.ref_audio), "return_json_only": True}
        with patch("time.time", return_value=1000):
            responses = [self.index.post("/tts", json=payload) for _ in range(3)]
        directories = set()
        for response in responses:
            self.assertEqual(response.status_code, 200, response.text)
            directory = Path(response.json()["output_dir"])
            self.assertTrue(directory.is_dir())
            directories.add(directory)
        self.assertEqual(len(directories), len(responses))

    def test_reference_upload_only_publishes_complete_files(self):
        with tempfile.TemporaryDirectory() as root, patch.object(self.api, "UPLOAD_AUDIO_DIR", root):
            def upload(content):
                return self.index.post("/upload_audio", files={"audio_file": ("voice.wav", content, "audio/wav")})

            self.assertEqual(upload(b"").status_code, 400)
            audio = b"x" * (1024 * 1024 + 1)
            first = upload(audio)
            self.assertEqual(first.status_code, 200, first.text)
            path = Path(first.json()["file_path"])
            self.assertEqual(path.read_bytes(), audio)
            with patch.object(self.api.os, "replace", side_effect=OSError("disk full")):
                self.assertEqual(upload(audio).json()["file_path"], str(path))
                self.assertEqual(upload(b"new").status_code, 500)
            self.assertEqual(list(Path(root).iterdir()), [path])
            path.write_bytes(b"old data in the same slot")
            self.assertEqual(upload(audio).status_code, 409)
            self.assertEqual(path.read_bytes(), b"old data in the same slot")
            (Path(root) / "folder.wav").mkdir()
            self.assertEqual([a["path"] for a in self.index.get("/uploaded_audios").json()], [str(path)])

    def test_preset_file_name_collision_does_not_overwrite_or_delete_another_name(self):
        preset = {
            "name": "Voice A", "emo_control_method": "1", "emo_weight": 0, "emo_vector": [],
            "emo_text": "calm", "emo_random": False, "max_tokens": 120, "interval_silence": 0,
            "do_sample": True, "top_p": 0.8, "top_k": 10, "temperature": 0.8,
            "length_penalty": 0.0, "num_beams": 3, "repetition_penalty": 10, "max_mel_tokens": 1500,
        }
        self.assertEqual(self.index.post("/presets", json=preset).status_code, 200)
        alias = {**preset, "name": "Voice? A", "emo_text": "replacement"}
        self.assertEqual(self.index.post("/presets", json=alias).status_code, 409)
        self.assertEqual(self.index.delete("/presets/Voice%3F%20A").status_code, 409)
        self.assertEqual(self.index.get("/presets").json()[0]["emo_text"], "calm")
        with patch.object(self.api.os, "replace", side_effect=OSError("disk full")):
            response = self.index.post("/presets", json={**preset, "emo_text": "new"})
        self.assertEqual(response.status_code, 500)
        self.assertEqual(self.index.get("/presets").json()[0]["emo_text"], "calm")
        self.assertEqual([p.name for p in Path(self.api.PRESETS_DIR).iterdir()], ["Voice A.json"])
        self.assertEqual(self.index.delete("/presets/Voice%20A").status_code, 200)

    def test_realtime_retains_all_worker_segments_before_done(self):
        def infer(ipc_queue, **kwargs):
            for index in range(50):
                ipc_queue.put({"event": "segment", "index": index})
            return {"final_audio": "final.wav"}

        engine = SimpleNamespace(get_ipc_queue=queue.Queue, infer_with_project=infer)
        with patch.object(self.api.args, "num_processes", 2), patch.object(self.api, "tts_engine", engine):
            response = self.index.post("/tts_realtime", json={"text": "test", "spk_audio_prompt": str(self.ref_audio)})
        self.assertEqual(response.status_code, 200)
        events = [json.loads(line) for line in response.text.splitlines()]
        self.assertEqual(events[:-1], [{"event": "segment", "index": i} for i in range(50)])
        self.assertEqual(events[-1]["event"], "done")

    def test_management_endpoints_report_multi_process_limit(self):
        engine = Mock()
        engine.get_project_info.return_value = {"name": "demo"}
        engine.tokenizer.split_segments.return_value = [["hello"]]
        requests = [
            ("GET", "/project_info", {"params": {"output_dir": "demo"}}, {"name": "demo"}),
            ("POST", "/preview_split", {"json": {"text": "hello"}},
             [{"index": 0, "text": "hello", "tokens": 1}]),
        ]
        for name in ("set_gpt_weights", "set_s2mel_weights", "set_bigvgan_weights"):
            getattr(engine, name).return_value = {"message": "success"}
            requests.append(("GET", f"/{name}", {"params": {"weights_path": "demo"}}, {"message": "success"}))

        with patch.object(self.api, "tts_engine", engine):
            for method, path, kwargs, expected in requests:
                with self.subTest(path=path):
                    engine.reset_mock()
                    with patch.object(self.api.args, "num_processes", 2):
                        response = self.index.request(method, path, **kwargs)
                    self.assertEqual(response.status_code, 501)
                    self.assertIn("--num-processes 1", response.json()["message"])
                    self.assertEqual(engine.mock_calls, [])

                    with patch.object(self.api.args, "num_processes", 1):
                        response = self.index.request(method, path, **kwargs)
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.json(), expected)

    def test_get_emotion_vector_validation(self):
        params = {"text": "test", "spk_audio_prompt": str(self.ref_audio), "return_json_only": True}
        for malformed in ("invalid JSON", "{}", '["text"]'):
            with self.subTest(malformed=malformed):
                response = self.index.get("/tts", params={**params, "emo_vector": malformed})
                self.assertEqual(response.status_code, 422)
        response = self.index.get("/tts", params={**params, "emo_vector": "[0.1, 0.2]"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["emo_vector"], [0.1, 0.2])

    def test_gpt_missing_language_returns_client_error(self):
        params = {"text": "test", "text_lang": "zh", "ref_audio_path": "ref.wav", "prompt_lang": "en"}
        for field in ("text_lang", "prompt_lang"):
            with self.subTest(field=field):
                response = self.gpt.get("/tts", params={k: v for k, v in params.items() if k != field})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["message"], f"{field} is required")

    def test_gpt_normalizes_languages_for_both_methods(self):
        params = {"text": "test", "text_lang": "ZH", "ref_audio_path": "ref.wav", "prompt_lang": "EN", "media_type": "raw"}
        for method, kwargs in (("GET", {"params": params}), ("POST", {"json": params})):
            with self.subTest(method=method):
                response = self.gpt.request(method, "/tts", **kwargs)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.content, b"pcm")
                req = self.gpt_engine.run.call_args.args[0]
                self.assertEqual((req["text_lang"], req["prompt_lang"]), ("zh", "en"))

    def test_gpt_auxiliary_references_are_forwarded_without_changing_split_defaults(self):
        params = {"text": "test", "text_lang": "zh", "ref_audio_path": "main.wav", "prompt_lang": "en",
                  "media_type": "raw", "aux_ref_audio_paths": ["a & b.wav", "second.wav"]}
        legacy = {key: value for key, value in params.items() if key != "aux_ref_audio_paths"}
        for method, split, kwargs in (
            ("GET", "cut0", {"params": params}),
            ("GET", "cut0", {"params": legacy, "json": params["aux_ref_audio_paths"]}),
            ("POST", "cut5", {"json": params}),
        ):
            with self.subTest(method=method):
                response = self.gpt.request(method, "/tts", **kwargs)
                self.assertEqual(response.status_code, 200, response.text)
                req = self.gpt_engine.run.call_args.args[0]
                self.assertEqual(req["aux_ref_audio_paths"], params["aux_ref_audio_paths"])
                self.assertEqual(req["text_split_method"], split)

    def test_gpt_empty_or_failed_inference_returns_json_before_audio_headers(self):
        def failed(req):
            raise FileNotFoundError("missing reference")
            yield

        params = {"text": "test", "text_lang": "zh", "ref_audio_path": "ref.wav", "prompt_lang": "en"}
        for streaming in (True, False):
            for infer in (failed, lambda req: iter([]), lambda req: iter([(24000, memoryview(b""))])):
                with self.subTest(streaming=streaming, infer=infer), patch.object(self.gpt_engine, "run", infer):
                    response = self.gpt.post("/tts", json={**params, "streaming_mode": streaming})
                    self.assertEqual(response.status_code, 400)
                    self.assertEqual(response.headers["content-type"], "application/json")
                    self.assertEqual(response.json()["message"], "tts failed")
                    self.assertTrue(response.json()["Exception"])
                    if infer is failed:
                        self.assertIn("missing reference", response.json()["Exception"])

    def test_gpt_stream_preserves_first_audio_and_rate_with_one_wav_header(self):
        params = {"text": "test", "text_lang": "zh", "ref_audio_path": "ref.wav", "prompt_lang": "en",
                  "streaming_mode": True}
        for fmt in ("raw", "wav"):
            packets = [(32000, memoryview(b"")), (24000, memoryview(b"ab")), (24000, memoryview(b"cd"))]
            with self.subTest(fmt=fmt), patch.object(self.gpt_engine, "run", return_value=iter(packets)):
                response = self.gpt.get("/tts", params={**params, "media_type": fmt})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["content-type"], f"audio/{fmt}")
                self.assertEqual(response.headers["x-audio-sample-rate"], "24000")
                header = self.api_v2.wave_header_chunk(sample_rate=24000) if fmt == "wav" else b""
                self.assertEqual(response.content, header + b"abcd")

    def test_gpt_checks_placeholder_before_sending_headers_but_keeps_valid_silence(self):
        params = {"text": "test", "text_lang": "zh", "ref_audio_path": "ref.wav", "prompt_lang": "en",
                  "media_type": "raw"}
        silence = memoryview(bytes(32000))

        def failed(req):
            yield 16000, silence
            raise FileNotFoundError("bad reference")

        with patch.object(self.gpt_engine, "run", failed):
            for streaming in (True, False):
                response = self.gpt.post("/tts", json={**params, "streaming_mode": streaming})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["Exception"], "bad reference")
        for following in (b"", b"ab"):
            packets = [(16000, silence), (16000, memoryview(following))]
            with patch.object(self.gpt_engine, "run", return_value=iter(packets)):
                response = self.gpt.post("/tts", json={**params, "streaming_mode": True})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.content, bytes(32000) + following)

    def test_gpt_failed_audio_encoding_is_not_a_successful_empty_stream(self):
        params = {"text": "test", "text_lang": "zh", "ref_audio_path": "ref.wav", "prompt_lang": "en",
                  "streaming_mode": True, "media_type": "aac"}
        with patch.object(self.api_v2.subprocess, "Popen") as popen:
            popen.return_value.communicate.return_value = (b"", b"encoder missing")
            popen.return_value.returncode = 1
            response = self.gpt.post("/tts", json=params)
            self.assertEqual(response.status_code, 400)
            self.assertIn("encoder missing", response.json()["Exception"])

    def test_gpt_stream_closes_inference_on_disconnect(self):
        closed = []

        def infer(req):
            try:
                yield 24000, memoryview(b"ab")
                self.fail("should stop after the first packet")
            finally:
                closed.append(True)

        async def disconnect(message):
            if message["type"] == "http.response.body":
                raise OSError("disconnected")

        async def call():
            response = await self.api_v2.tts_handle({
                "text": "test", "text_lang": "zh", "ref_audio_path": "ref.wav", "prompt_lang": "en",
                "streaming_mode": True, "media_type": "raw",
            })
            with self.assertRaises(ClientDisconnect):
                await response({"type": "http", "asgi": {"spec_version": "2.4"}}, None, disconnect)
            self.assertEqual(closed, [True])

        with patch.object(self.gpt_engine, "run", infer):
            asyncio.run(call())
