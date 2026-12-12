import asyncio
import base64
import io
import json
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from tests.support import load_test_server


class AudioStream(httpx.AsyncByteStream):
    def __init__(self, *chunks):
        self.closed = False
        self.chunks = chunks or [b"abc", b"def"]

    async def __aiter__(self):
        for chunk in self.chunks:
            if isinstance(chunk, Exception):
                raise chunk
            yield chunk

    async def aclose(self):
        self.closed = True


def wav(pcm, rate=24000):
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setparams((1, 2, rate, 0, 'NONE', ''))
        audio.writeframes(pcm)
    return output.getvalue()


class TTSProxyTests(unittest.TestCase):
    def setUp(self):
        self.server = load_test_server()
        self.client = TestClient(self.server.app, raise_server_exceptions=False)
        self.addCleanup(self.client.close)
        config = patch.object(self.server, "_current_config", return_value=self.server.DEFAULT_CONFIG)
        config.start()
        self.addCleanup(config.stop)

    def speak(self, upstream, **params):
        transport = httpx.MockTransport(upstream)
        proxy = httpx.AsyncClient(transport=transport)
        self.addCleanup(lambda: asyncio.run(proxy.aclose()))
        query = {"engine": "gptsovits", "text": "test", "ref_audio_path": "demo.wav", **params}
        with patch.object(self.server, "HTTP_CLIENT", proxy):
            return self.client.get("/api/tts/speak", params=query)

    def test_error_arrives_before_audio_headers(self):
        def reject(request):
            return httpx.Response(400, json={"message": "reference is required"})

        for streaming in (True, False):
            with self.subTest(streaming=streaming):
                response = self.speak(reject, streaming_mode=streaming)
                self.assertEqual(response.status_code, 400)
                detail = response.json()["detail"]
                self.assertEqual(detail["error_code"], "GPTSOVITS_HTTP_ERROR")
                self.assertIn("reference is required", detail["message"])

    def test_streaming_forwards_both_methods_and_releases_connection(self):
        for method in ("GET", "POST"):
            stream = AudioStream()

            def synthesize(request):
                self.assertEqual(request.method, method)
                params = request.url.params if method == "GET" else json.loads(request.content)
                self.assertEqual(params["media_type"], "raw")
                return httpx.Response(200, stream=stream)

            with self.subTest(method=method):
                response = self.speak(synthesize, streaming_mode=True, method=method)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["content-type"], "audio/raw")
                self.assertEqual(response.content, b"abcdef")
                self.assertTrue(stream.closed)

    def test_wav_stream_keeps_header_rate_and_configured_method(self):
        header = wav(b"")
        stream = AudioStream(header[:12], header[12:], b"\x01\x02", b"\x03\x04")
        def synthesize(request):
            self.assertEqual(request.method, "GET")
            self.assertEqual(request.url.params["media_type"], "wav")
            self.assertEqual(request.url.params["ref_audio_path"], "audio_ref/中文？.WAV")
            return httpx.Response(200, stream=stream, headers={"Content-Type": "audio/wav"})
        with patch.dict(self.server.DEFAULT_CONFIG["tts"]["gptsovits"], method="GET"):
            response = self.speak(synthesize, streaming_mode=True, media_type="wav",
                                  ref_audio_path="audio_ref/中文？.WAV")
        self.assertEqual(response.status_code, 200, response.text[:100])
        self.assertEqual(response.headers["content-type"], "audio/wav")
        self.assertEqual(response.headers["x-tts-streaming"], "1")
        self.assertEqual(response.content, header + b"\x01\x02\x03\x04")
        self.assertTrue(stream.closed)

    def test_failed_stream_before_first_sample_gets_real_reference_error_once(self):
        calls = []
        stream = AudioStream(wav(b""), httpx.RemoteProtocolError("incomplete chunked read"))
        def synthesize(request):
            calls.append(json.loads(request.content)["streaming_mode"])
            if len(calls) == 1:
                return httpx.Response(200, stream=stream, headers={"Content-Type": "audio/wav"})
            return httpx.Response(400, json={"message": "tts failed", "Exception": "demo.wav not exists"})
        response = self.speak(synthesize, streaming_mode=True, media_type="wav")
        self.assertEqual(calls, [True, False])
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"]["error_code"], "GPTSOVITS_REFERENCE_ERROR")
        self.assertTrue(stream.closed)

    def test_stream_failure_before_audio_can_recover_with_complete_wav(self):
        part = AudioStream(httpx.RemoteProtocolError("incomplete chunked read"))
        audio = wav(b"\x01\x02")
        def synthesize(request):
            if request.url.params["streaming_mode"] == "true":
                return httpx.Response(200, stream=part)
            return httpx.Response(200, content=audio, headers={"content-type": "audio/wav"})
        response = self.speak(synthesize, method="GET", streaming_mode=True, media_type="wav")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, audio)
        self.assertNotIn("x-tts-streaming", response.headers)
        self.assertTrue(part.closed)

    def test_missing_reference_stops_before_synthesis(self):
        response = self.speak(lambda _: self.fail("unexpected inference"), ref_audio_path=" ")
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["detail"]["error_code"], "GPTSOVITS_REFERENCE_ERROR")

    def test_gpt_failure_frame_is_not_mistaken_for_a_normal_pause(self):
        header = wav(b"", 16000)
        for tail in [httpx.RemoteProtocolError("truncated"), b"\x01\x02"]:
            calls = []
            stream = AudioStream(header, bytes(500), bytes(31500), tail)
            def synthesize(request):
                calls.append(request)
                return httpx.Response(200, stream=stream, headers={"content-type": "audio/wav"})
            response = self.speak(synthesize, streaming_mode=True, media_type="wav")
            self.assertEqual(len(calls), 1)
            self.assertTrue(stream.closed)
            if isinstance(tail, Exception):
                self.assertEqual(response.status_code, 502)
                self.assertEqual(response.json()["detail"]["error_code"], "GPTSOVITS_MODEL_ERROR")
            else:
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.content, header + bytes(32000) + tail)

    def test_invalid_gpt_method_or_address_is_not_retried_as_post(self):
        for params in ({"method": "PATCH"}, {"api_url": "127.0.0.1:9880"}):
            response = self.speak(lambda _: self.fail("unexpected inference"), **params)
            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.json()["detail"]["error_code"], "GPTSOVITS_CONFIG_ERROR")

    def test_gpt_model_failures_and_non_audio_responses_are_not_playable(self):
        for status, content, mime, code in [
            (400, b"""{"message":"tts failed","Exception":"'NoneType' object has no attribute 'model'"}""",
             "application/json", "GPTSOVITS_MODEL_ERROR"),
            (200, wav(bytes(32000), 16000), "audio/wav", "GPTSOVITS_MODEL_ERROR"),
            (200, b'{"message":"failed"}', "application/json", "GPTSOVITS_BAD_AUDIO"),
            (200, b"not wave", "audio/wav", "GPTSOVITS_BAD_AUDIO"),
            (200, wav(b""), "audio/wav", "GPTSOVITS_BAD_AUDIO"),
        ]:
            for streaming in (True, False):
                with self.subTest(mime=mime, code=code, size=len(content), streaming=streaming):
                    upstream = AudioStream(content)
                    response = self.speak(lambda _: httpx.Response(status, stream=upstream,
                        headers={"content-type": mime}), streaming_mode=streaming, media_type="wav")
                    self.assertIn(response.status_code, (400, 502))
                    self.assertEqual(response.json()["detail"]["error_code"], code)
                    self.assertTrue(upstream.closed)

    def test_bad_emotion_vector_does_not_trigger_inference(self):
        def unexpected(request):
            self.fail("Invalid vectors must be rejected before inference")

        for vector in ("invalid", "{}", "[true]", "[NaN]", '["text"]'):
            with self.subTest(vector=vector):
                response = self.speak(unexpected, engine="indextts", emo_vector=vector,
                                      spk_audio_prompt="speaker.wav")
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.json()["detail"]["error_code"], "INDEXTTS_INVALID_EMO_VECTOR")

    def test_cache_preserves_encoded_audio_and_clears_only_its_files(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(self.server, "AUDIO_CACHE_DIR", Path(folder)):
            unrelated = Path(folder) / "notes.wav"
            unrelated.write_bytes(b"keep")
            for payload, content_type in (
                (b"RIFF1234WAVE", "audio/wav"), (b"ID3mp3", "audio/mpeg"),
                (b"\xff\xf3mp3", "audio/mpeg"), (b"fLaC1234", "audio/flac"), (b"OggS1234", "audio/ogg"),
            ):
                body = {"cache_key": "key", "audio_data": base64.b64encode(payload).decode("ascii")}
                saved = self.client.post("/api/tts/cache", json=body)
                self.assertEqual(saved.status_code, 200)
                cached = self.client.get("/api/tts/cache", params={"cache_key": "key"})
                self.assertEqual(cached.headers["content-type"], content_type)
                self.assertEqual(cached.content, payload)
            for bad in ("", "@@"):
                response = self.client.post("/api/tts/cache", json={"cache_key": "key", "audio_data": bad})
                self.assertEqual(response.status_code, 400)
            self.assertEqual(self.client.get("/api/tts/cache/stats").json()["count"], 1)
            self.assertEqual(self.client.get("/api/tts/cache?cache_key=key").content, b"OggS1234")
            self.assertEqual(self.client.delete("/api/tts/cache").status_code, 200)
            self.assertEqual(self.client.get("/api/tts/cache?cache_key=key").status_code, 204)
            self.assertEqual(unrelated.read_bytes(), b"keep")
