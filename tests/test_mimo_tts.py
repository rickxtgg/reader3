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
from fastapi import HTTPException

import mimo_tts
from tests.test_tts_proxy import AudioStream, wav


def completion(audio, *, reason="stop", field="message"):
    encoded = base64.b64encode(audio).decode("ascii")
    return {"choices": [{field: {"audio": {"data": encoded}}, "finish_reason": reason}]}


def event(audio, **kwargs):
    return ("data: " + json.dumps(completion(audio, **kwargs)) + "\n\n").encode()


class MiMoTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.requests = []
        self.responses = []
        rate_dir = tempfile.TemporaryDirectory()
        self.addCleanup(rate_dir.cleanup)
        # 每个测试独立使用一个事件循环。单路用例还可用 locked() 检查许可是否归还。
        self.changed = patch.multiple(mimo_tts, _gate=asyncio.Semaphore(1),
                                      RATE_FILE=Path(rate_dir.name) / "rate.json")
        self.changed.start()
        self.addCleanup(self.changed.stop)
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(self.handle))

    async def asyncTearDown(self):
        await self.client.aclose()

    def handle(self, request):
        self.assertEqual(request.method, "POST")
        self.assertEqual(str(request.url), "https://api.xiaomimimo.com/v1/chat/completions")
        self.assertEqual(request.headers["api-key"], "test-credential")
        self.requests.append(json.loads(request.content))
        result = self.responses.pop(0)
        if isinstance(result, Exception):
            raise result
        return result

    async def speak(self, text="测试", api_key="test-credential", **kwargs):
        return await mimo_tts.synthesize(self.client, api_key=api_key, text=text, **kwargs)

    async def error(self, code, **kwargs):
        with self.assertRaises(HTTPException) as ctx:
            await self.speak(**kwargs)
        exc = ctx.exception
        self.assertNotEqual(exc.status_code, 401)
        self.assertNotIn("test-credential", str(exc))
        self.assertEqual(exc.detail["error_code"], "MIMO_" + code)

    async def test_preset_design_and_clone_use_different_message_and_voice_formats(self):
        audio = wav(b"ab")
        self.responses = [httpx.Response(200, json=completion(audio)) for _ in range(3)]
        preset = await self.speak(voice="茉莉")
        self.assertEqual(preset.body, audio)
        self.assertEqual(preset.headers["content-type"], "audio/wav")
        self.assertEqual(self.requests[0]["model"], "mimo-v2.5-tts")
        self.assertEqual(self.requests[0]["audio"], {"voice": "茉莉", "format": "wav"})
        self.assertEqual(self.requests[0]["messages"], [{"role": "assistant", "content": "测试"}])

        await self.speak(mode="design", style="  温柔\n慢速  ", stream=True)
        self.assertEqual(self.requests[1]["model"], "mimo-v2.5-tts-voicedesign")
        self.assertEqual(self.requests[1]["audio"], {"format": "wav"})
        self.assertEqual(self.requests[1]["messages"], [
            {"role": "user", "content": "温柔\n慢速"}, {"role": "assistant", "content": "测试"}])

        sample = "data:audio/wav;base64," + base64.b64encode(audio).decode("ascii")
        await self.speak(mode="clone", sample=sample, style="平静")
        self.assertEqual(self.requests[2]["model"], "mimo-v2.5-tts-voiceclone")
        self.assertEqual(self.requests[2]["audio"]["voice"], sample)
        self.assertEqual(self.requests[2]["messages"][0]["content"], "平静")

    async def test_invalid_local_settings_do_not_call_provider(self):
        for args in ({"api_key": ""}, {"api_key": "bad\nkey"}, {"voice": "other"},
                     {"mode": "design", "style": " "}, {"mode": "clone"}, {"text": "  "}):
            with self.subTest(args=args):
                await self.error("CONFIG_ERROR", **args)
        self.assertFalse(self.requests)

    async def test_four_live_streams_hold_permits_until_closed(self):
        mimo_tts._gate = asyncio.Semaphore(mimo_tts.MAX_CONCURRENT_REQUESTS)
        self.responses = [httpx.Response(200, stream=AudioStream(event(b"ab"))) for _ in range(4)]
        self.responses.append(httpx.Response(200, json=completion(wav(b"cd"))))
        streams = await asyncio.wait_for(asyncio.gather(*(self.speak(stream=True) for _ in range(4))), 3)
        self.assertTrue(mimo_tts._gate.locked())
        fifth = asyncio.create_task(self.speak())
        await asyncio.sleep(0)
        self.assertFalse(fifth.done())
        self.assertEqual(len(self.requests), 4)
        await streams[0].chunks.aclose()
        self.assertEqual((await asyncio.wait_for(fifth, 3)).body, wav(b"cd"))
        for stream in streams[1:]:
            await stream.chunks.aclose()
        self.assertFalse(mimo_tts._gate.locked())

    async def test_local_rate_limit_waits_and_rechecks_before_sending_next_part(self):
        self.responses = [httpx.Response(200, json=completion(wav(b"ab"))) for _ in range(2)]
        waits = []

        async def advance(delay):
            self.assertEqual(len(self.requests), 1)
            waits.append(delay)
            clock.time.return_value += 59.5 if len(waits) == 1 else delay

        with patch.object(mimo_tts, "REQUESTS_PER_MINUTE", 1), patch.object(mimo_tts, "time") as clock:
            clock.time.return_value = 1000
            with patch.object(asyncio, "sleep", advance):
                self.assertEqual((await self.speak(text="长" * 550)).body, wav(b"abab"))
        self.assertEqual(waits, [60, 0.5])
        self.assertEqual(len(self.requests), 2)

    async def test_cancelling_local_wait_does_not_send_or_reserve_another_request(self):
        self.responses = [httpx.Response(200, json=completion(wav(b"ab")))]
        waiting = asyncio.Event()

        async def hold(delay):
            waiting.set()
            await asyncio.Event().wait()

        with patch.object(mimo_tts, "REQUESTS_PER_MINUTE", 1), patch.object(asyncio, "sleep", hold):
            await self.speak()
            pending = asyncio.create_task(self.speak())
            await asyncio.wait_for(waiting.wait(), 3)
            pending.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await pending
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(len(json.loads(mimo_tts.RATE_FILE.read_bytes())["calls"]), 1)
        self.assertFalse(mimo_tts._gate.locked())

    async def test_provider_cooldown_blocks_other_requests_without_retrying(self):
        for status, header, wait in [(429, "12", 12), (429, "Thu, 01 Jan 1970 00:17:00 GMT", 20),
                                     (200, "unknown", 10)]:
            with self.subTest(status=status, header=header), patch.object(mimo_tts, "time") as clock:
                clock.time.return_value = 1000
                self.responses = [
                    httpx.Response(status, headers={"retry-after": header}, json={"error": {"code": 429}}),
                    httpx.Response(200, json=completion(wav(b"ab"))),
                ]
                with self.assertRaises(HTTPException) as ctx:
                    await self.speak(stream=True)
                self.assertEqual(ctx.exception.headers["Retry-After"], str(wait))
                self.assertEqual(ctx.exception.status_code, 429)
                clock.time.return_value += wait - 0.2
                await self.error("RATE_LIMIT")
                self.assertEqual(len(self.responses), 1)
                clock.time.return_value += 1
                self.assertEqual((await self.speak()).body, wav(b"ab"))

    async def test_concurrent_reservations_share_the_last_slot(self):
        with patch.object(mimo_tts, "REQUESTS_PER_MINUTE", 1), patch.object(mimo_tts, "time") as clock:
            clock.time.return_value = 1000
            results = await asyncio.gather(*(asyncio.to_thread(mimo_tts._rate_window) for _ in range(4)))
        self.assertEqual(results.count(None), 1)
        self.assertEqual(results.count(60), 3)

    async def test_splits_long_text_at_sentence_end_and_merges_pcm_once(self):
        first = "段" * 470 + "。”"
        second = "续" * 100
        self.responses = [httpx.Response(200, json=completion(wav(pcm))) for pcm in (b"ab", b"cd")]
        response = await self.speak(text=first + second, style="轻柔")
        self.assertEqual([r["messages"][-1]["content"] for r in self.requests], [first, second])
        self.assertEqual(response.body, wav(b"abcd"))

    def test_parts_keep_quotes_decimals_and_short_markers_together(self):
        first = "“" + "甲" * 320 + "！？”"
        second = "数值为3.14，" + "乙" * 250
        self.assertEqual(list(mimo_tts._parts(first + second)), [first, second])
        for token in ("3.1415", "[轻声，慢读]", "<停顿>", "【轻声】", "（叹气）", "……”"):
            with self.subTest(token=token):
                text = "甲" * 498 + token + "乙" * 150
                parts = list(mimo_tts._parts(text))
                self.assertEqual("".join(parts), text)
                self.assertTrue(any(token in part for part in parts))
                self.assertTrue(all(len(part) <= 500 for part in parts))
                self.assertFalse(parts[1].startswith("…"))

    def test_parts_avoid_tiny_fragments_and_blank_requests(self):
        for text in ("短。" + "甲" * 499, "乙" * 1001, ("some words " * 65).strip()):
            parts = list(mimo_tts._parts(text))
            self.assertEqual("".join(parts), text)
            self.assertTrue(all(40 <= len(part) <= 500 for part in parts))
        parts = list(mimo_tts._parts("甲" + " " * 1100 + "乙"))
        self.assertEqual([part.strip() for part in parts], ["甲", "乙"])

    async def test_error_statuses_are_sanitized_and_not_retried(self):
        for status, code in [(400, "CONFIG_ERROR"), (401, "AUTH_ERROR"), (403, "AUTH_ERROR"),
                             (402, "QUOTA_ERROR"), (421, "CONTENT_ERROR"),
                             (500, "SERVICE_ERROR"), (302, "SERVICE_ERROR")]:
            self.responses.append(httpx.Response(status, text="test-credential"))
            await self.error(code)
        for stream in (False, True):
            self.responses.append(httpx.Response(200, json={
                "error": {"code": "401", "message": "test-credential"}}))
            await self.error("AUTH_ERROR", stream=stream)
        self.responses.append(httpx.ConnectError("test-credential"))
        await self.error("CONNECT_ERROR")
        self.responses.append(httpx.Response(429, text="test-credential"))
        await self.error("RATE_LIMIT")

    async def test_malformed_or_truncated_wav_never_returns_a_clip(self):
        bad_rate = bytearray(wav(b"ab"))
        bad_rate[24:28] = bytes(4)
        for data in (completion(b""), completion(b"garbage"), completion(wav(b"ab")[:-1]),
                     completion(wav(b"abc")), completion(bad_rate),
                     completion(wav(b"abcd"), reason="length"), {"choices": []}):
            with self.subTest(data=data):
                self.responses.append(httpx.Response(200, json=data))
                await self.error("BAD_AUDIO")

    async def test_sse_can_split_pcm_samples_across_events(self):
        stream = AudioStream(event(b"a", reason=None), event(b"bcd", reason=None), b"data: [DONE]\n\n")
        self.responses.append(httpx.Response(200, stream=stream))
        response = await self.speak(stream=True)
        body = b"".join([part async for part in response.body_iterator])
        self.assertEqual(body[44:], b"abcd")
        self.assertTrue(stream.closed)

    async def test_long_stream_emits_one_header_for_all_parts(self):
        self.responses.extend([httpx.Response(200, stream=AudioStream(event(b"ab"))),
                               httpx.Response(200, stream=AudioStream(event(b"cd")))])
        response = await self.speak(text="测" * 501, stream=True)
        body = b"".join([part async for part in response.body_iterator])
        self.assertEqual(body[44:], b"abcd")

    async def test_first_sample_precedes_delayed_tail_and_second_request(self):
        resume = asyncio.Event()

        class DelayedStream(AudioStream):
            async def __aiter__(self):
                yield b'data: {"choices": [], "usage": {}}\r\n\r\n'
                yield event(b"ab", reason=None, field="delta")
                await resume.wait()
                yield event(b"cd")

        first, second = "甲" * 100 + "。", "乙" * 340 + "！" + "丙" * 100
        self.responses.extend([httpx.Response(200, stream=DelayedStream()),
                               httpx.Response(200, stream=AudioStream(event(b"ef")))])
        response = await asyncio.wait_for(self.speak(text=first + second, stream=True), timeout=2)
        part = await asyncio.wait_for(anext(response.body_iterator), timeout=2)
        self.assertEqual(part[44:], b"ab")
        self.assertEqual([r["messages"][-1]["content"] for r in self.requests], [first])
        resume.set()
        self.assertEqual(b"".join([p async for p in response.body_iterator]), b"cdef")
        self.assertEqual(self.requests[1]["messages"][-1]["content"], second)

    async def test_pcm_stream_validates_first_sample_and_keeps_24khz_rate(self):
        frame = event(b"ab", reason=None, field="delta").replace(b" [", b"\ndata: [", 1)
        stream = AudioStream(b": keep alive\n\n", frame[:3], frame[3:], event(b"cd"),
                             AssertionError("stop should close the stream"))
        self.responses.append(httpx.Response(200, stream=stream))
        response = await self.speak(stream=True)
        self.assertFalse(stream.closed)
        self.assertTrue(self.requests[0]["stream"])
        self.assertEqual(self.requests[0]["audio"]["format"], "pcm16")
        self.assertEqual(response.headers.get("X-TTS-Streaming"), "1")
        body = b"".join([part async for part in response.body_iterator])
        with wave.open(io.BytesIO(body), "rb") as header:
            self.assertEqual(header.getframerate(), 24000)
            self.assertEqual(header.getsampwidth(), 2)
        self.assertEqual(body[44:], b"abcd")
        self.assertTrue(stream.closed)

    async def test_empty_or_rejected_sse_errors_precede_headers(self):
        for frame, code in [(b"data: [DONE]\n\n", "BAD_AUDIO"),
                            (b'data: {"error":{"status":421}}\n\n', "CONTENT_ERROR"),
                            (event(b"abc"), "BAD_AUDIO"),
                            (event(b"ab", reason="length"), "BAD_AUDIO")]:
            stream = AudioStream(frame)
            self.responses.append(httpx.Response(200, stream=stream))
            await self.error(code, stream=True)
            self.assertTrue(stream.closed)

    async def test_broken_stream_does_not_report_clean_end_to_cache(self):
        for trailer, code in [(b"", "BAD_AUDIO"), (b'data: {"choices":', "BAD_AUDIO"),
                              (event(b"c", reason=None) + b"data: [DONE]\n\n", "BAD_AUDIO"),
                              (b'data: {"choices":[{"delta":{"audio":42}}]}\n\ndata: [DONE]\n\n', "BAD_AUDIO"),
                              (b'data: {"error":{"code":421}}\n\n', "CONTENT_ERROR"),
                              (httpx.ReadError("test-credential"), "CONNECT_ERROR")]:
            with self.subTest(trailer=trailer):
                stream = AudioStream(event(b"ab", reason=None), trailer)
                self.responses.append(httpx.Response(200, stream=stream))
                response = await self.speak(stream=True)
                self.assertEqual((await anext(response.body_iterator))[44:], b"ab")
                with self.assertRaises(HTTPException) as ctx:
                    await anext(response.body_iterator)
                self.assertEqual(ctx.exception.detail["error_code"], "MIMO_" + code)
                self.assertNotIn("test-credential", str(ctx.exception))
                self.assertTrue(stream.closed)
                self.assertFalse(mimo_tts._gate.locked())

    async def test_downstream_disconnect_releases_upstream_and_permit(self):
        stream = AudioStream(event(b"ab", reason=None), event(b"cd"))
        self.responses.append(httpx.Response(200, stream=stream))
        response = await self.speak(stream=True)

        async def send(message):
            raise RuntimeError("offline")

        with self.assertRaises(RuntimeError):
            await response({"type": "http", "asgi": {"spec_version": "2.4"}}, None, send)
        self.assertTrue(stream.closed)
        self.assertFalse(mimo_tts._gate.locked())
