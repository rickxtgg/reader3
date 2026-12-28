"""通过电脑端访问 MiMo，向已有播放器返回完整或流式 WAV。"""
import asyncio
import base64
import io
import json
import math
import re
import time
import wave
from contextlib import asynccontextmanager
from email.utils import parsedate_to_datetime
from pathlib import Path

import httpx
from fastapi import HTTPException
from fastapi.responses import Response, StreamingResponse

from book_index_utils import file_lock, write_json_atomic


VOICES = ("mimo_default", "冰糖", "茉莉", "苏打", "白桦", "Mia", "Chloe", "Milo", "Dean")
_MODELS = {
    "preset": "mimo-v2.5-tts",
    "design": "mimo-v2.5-tts-voicedesign",
    "clone": "mimo-v2.5-tts-voiceclone",
}
_URL = "https://api.xiaomimimo.com/v1/chat/completions"
MAX_CONCURRENT_REQUESTS = 4
_gate = asyncio.Semaphore(MAX_CONCURRENT_REQUESTS)
RATE_FILE = Path("mimo-rate.json")
REQUESTS_PER_MINUTE = 90


def _fail(code, message, status=502):
    raise HTTPException(status, detail={"error_code": "MIMO_" + code, "message": message}) from None


def _upstream_error(status):
    # 上游 401 不代表局域网配对失效，错误体也可能包含正文或凭证。
    if status in (401, 403):
        _fail("AUTH_ERROR", "MiMo 鉴权失败，请在电脑上检查密钥和模型权限")
    if status == 402:
        _fail("QUOTA_ERROR", "MiMo 额度不足，请检查账户余额")
    if status == 429:
        _fail("RATE_LIMIT", "MiMo 请求过于频繁，请稍后重试", 429)
    if status == 421:
        _fail("CONTENT_ERROR", "MiMo 未通过本段内容审核，请选择其他段落或引擎")
    if status in (400, 422):
        _fail("CONFIG_ERROR", "MiMo 拒绝了合成参数，请检查正文、风格和音色")
    _fail("SERVICE_ERROR", "MiMo 合成服务暂时不可用，请稍后重试")


def _bad_audio():
    _fail("BAD_AUDIO", "MiMo 返回的音频无效或不完整，请重试")


_BOUNDARY = re.compile(
    r"(?P<keep>\[[^\]\n]{1,64}\]|【[^】\n]{1,64}】|<[^>\n]{1,64}>"
    r"|\([^)\n]{1,64}\)|（[^）\n]{1,64}）|(?<!\d)\d+(?:\.\d+)+)"
    r"""|(?P<sentence>[。！？.!?…；;\n]+[”’」』）"')】》]*)"""
    r"|(?P<pause>[，、：,:]+)|(?P<space>\s+)"
)


def _parts(text, *, stream=False):
    # 仅在上游拆句，播放器、进度和缓存仍以原段落为单位。
    while len(text) > 500:
        limit = min(500, len(text) - 48)  # 避免只剩几个字再单独请求一次。
        breaks = {"sentence": [], "pause": [], "space": []}
        # 多看一小段，避免在小数、短标记或句末引号中间硬切。
        for match in _BOUNDARY.finditer(text[:limit + 66]):
            if match.end() > limit:
                if 0 < match.start() <= limit:
                    limit = match.start()
                    if match.lastgroup in ("sentence", "pause") and limit > 1 and text[limit - 1].isalpha():
                        limit -= 1  # 标点恰好超限时，带上它前面的字。
                break
            if match.lastgroup != "keep":
                breaks[match.lastgroup].append(match.end())

        def boundary(low, high):
            return next((end for group in breaks.values() for end in reversed(group)
                         if low <= end <= high), None)

        # 流式只在长段开头有自然停顿时提前合成第一小段。
        cut = (stream and boundary(64, 180)) or boundary(limit // 2, limit) or limit
        if text[:cut].strip():
            yield text[:cut]
            stream = False
        text = text[cut:]
    if text.strip():
        yield text


def _retry_seconds(value):
    try:
        if value and value.isdecimal():
            return max(1, int(value))
        if value:
            return max(1, math.ceil(parsedate_to_datetime(value).timestamp() - time.time()))
    except (ValueError, OverflowError, OSError, TypeError):
        pass
    return 10


def _rate_window(cooldown=0):
    """跨进程预订一次请求。仅本地窗口已满时返回等待秒数，上游限流继续报告 429。"""
    try:
        with file_lock(RATE_FILE):
            now = time.time()
            state = json.loads(RATE_FILE.read_bytes()) if RATE_FILE.exists() else {}
            calls = [t for t in state.get("calls", []) if now - 60 < t <= now]
            until = max(state.get("until", 0), now + cooldown)
            if until <= now:
                if len(calls) >= REQUESTS_PER_MINUTE:
                    return calls[0] + 60 - now
                calls.append(now)
            if cooldown or until <= now:
                write_json_atomic(RATE_FILE, {"calls": calls, "until": until if cooldown else 0})
    except (OSError, ValueError, TypeError, AttributeError, OverflowError):
        _fail("CONFIG_ERROR", "无法读写 MiMo 请求记录，请检查电脑端的 mimo-rate.json", 503)
    if until > now:
        wait = math.ceil(until - now)
        raise HTTPException(429, headers={"Retry-After": str(wait)}, detail={
            "error_code": "MIMO_RATE_LIMIT", "message": f"MiMo 请求过于频繁，请在 {wait} 秒后重试",
        })


@asynccontextmanager
async def _request(client, key, body):
    async with _gate:
        # 等待期间释放文件锁和工作线程。唤醒后再次竞争名额，取消时不再发送。
        while delay := await asyncio.to_thread(_rate_window):
            await asyncio.sleep(delay)
        try:
            async with client.stream("POST", _URL, headers={"api-key": key}, json=body,
                                     timeout=180, follow_redirects=False) as response:
                if not response.is_success:
                    _upstream_error(response.status_code)
                yield response
        except HTTPException as exc:
            if exc.status_code == 429:
                # 上游也可能通过 JSON 或 SSE 在 HTTP 200 中返回 429。
                await asyncio.to_thread(_rate_window, _retry_seconds(response.headers.get("Retry-After")))
            raise
        except httpx.RequestError:
            _fail("CONNECT_ERROR", "连接 MiMo 失败，请检查电脑网络或稍后重试")


def _choice(data):
    if not isinstance(data, dict):
        _bad_audio()
    if error := data.get("error"):
        if isinstance(error, dict):
            for field in ("status", "status_code", "code"):
                status = str(error.get(field))
                if re.fullmatch("[45][0-9]{2}", status):
                    _upstream_error(int(status))
        _upstream_error(502)
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        _bad_audio()
    choice = choices[0]
    if choice.get("finish_reason") not in (None, "stop"):
        _bad_audio()
    return choice


def _audio(choice):
    for field in ("delta", "message"):
        message = choice.get(field)
        audio = message.get("audio") if isinstance(message, dict) else None
        if audio is None:
            continue
        if not isinstance(audio, dict):
            _bad_audio()
        if audio.get("data") not in (None, ""):
            try:
                return base64.b64decode(audio["data"], validate=True)
            except (ValueError, TypeError):
                _bad_audio()
    return b""


def _wav(pcm, rate):
    out = io.BytesIO()
    with wave.open(out, "wb") as output:
        output.setparams((1, 2, rate, 0, "NONE", ""))
        output.writeframes(pcm)
    return out.getvalue()


async def _buffered(client, key, requests):
    rate = None
    frames = []
    for body in requests:
        async with _request(client, key, body) as response:
            await response.aread()
            try:
                data = _audio(_choice(response.json()))
                if int.from_bytes(data[4:8], "little") + 8 > len(data):
                    _bad_audio()
                with wave.open(io.BytesIO(data), "rb") as audio:
                    if (audio.getnchannels() != 1 or audio.getsampwidth() != 2
                            or not 8000 <= audio.getframerate() <= 96000
                            or (rate is not None and rate != audio.getframerate())):
                        _bad_audio()
                    rate = audio.getframerate()
                    # wave 将不完整的采样数向下取整。多读一帧才能发现末尾的半个采样。
                    pcm = audio.readframes(audio.getnframes() + 1)
                    if not pcm or len(pcm) != audio.getnframes() * 2:
                        _bad_audio()
                    frames.append(pcm)
            except (ValueError, wave.Error, EOFError, RuntimeError):
                _bad_audio()
    return Response(_wav(b"".join(frames), rate), media_type="audio/wav")


async def _pcm(client, key, requests):
    for body in requests:
        async with _request(client, key, body) as response:
            if "application/json" in response.headers.get("content-type", "").lower():
                await response.aread()
                try:
                    _choice(response.json())  # HTTP 200 也可能是业务错误
                except ValueError:
                    _bad_audio()
                _bad_audio()
            pending = ""
            tail = b""
            received = False
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    if not line and pending:
                        _bad_audio()
                    continue
                pending += line[5:].strip()
                if pending == "[DONE]":
                    break
                try:
                    data = json.loads(pending)
                except ValueError:
                    # 同一个 SSE 事件中的 JSON 可以分成多个 data 行。
                    if len(pending) > 20 * 1024 * 1024:
                        _bad_audio()
                    continue
                pending = ""
                # 用量统计可以单独推送，不算音频或结束信号。
                if (isinstance(data, dict) and not data.get("error")
                        and data.get("choices") == [] and isinstance(data.get("usage"), dict)):
                    continue
                choice = _choice(data)
                chunk = tail + _audio(choice)
                # 一个 PCM16 采样可能横跨两次推送。
                end = len(chunk) - len(chunk) % 2
                tail = chunk[end:]
                stopped = choice.get("finish_reason") == "stop"
                if stopped and tail:
                    _bad_audio()
                if end:
                    received = True
                    yield chunk[:end]
                if stopped:
                    break
            else:
                # 网络静默截断时不能让播放器将前半段写入缓存。
                _bad_audio()
            if not received or tail:
                _bad_audio()


class _AudioStream(StreamingResponse):
    def __init__(self, first, chunks):
        self.chunks = chunks

        async def audio():
            # 空 WAV 头的 data 长度由浏览器在收齐 PCM 后回填。
            yield _wav(b"", 24000) + first
            async for chunk in chunks:
                yield chunk

        super().__init__(audio(), media_type="audio/wav", headers={"X-TTS-Streaming": "1"})

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self.chunks.aclose()


async def synthesize(client, *, api_key, text, mode="preset", voice="mimo_default",
                     style="", sample=None, stream=False):
    key = (api_key or "").strip()
    text = text.strip()
    style = style.strip()
    if not key or not key.isascii() or not key.isprintable() or " " in key:
        _fail("CONFIG_ERROR", "请在电脑上配置有效的 MiMo API Key", 400)
    if not text or mode not in _MODELS:
        _fail("CONFIG_ERROR", "请选择合成模式并提供正文", 400)
    if mode == "preset" and voice not in VOICES:
        _fail("CONFIG_ERROR", "请选择有效的 MiMo 音色", 400)
    if mode == "design" and not style:
        _fail("CONFIG_ERROR", "请先填写音色描述", 400)
    if mode == "clone" and not sample:
        _fail("CONFIG_ERROR", "请先选择音色样本", 400)

    stream = stream and mode == "preset"
    audio = {"format": "pcm16" if stream else "wav"}
    if mode != "design":
        audio["voice"] = voice if mode == "preset" else sample
    messages = [{"role": "user", "content": style}] if style else []
    requests = ({
        "model": _MODELS[mode],
        "messages": [*messages, {"role": "assistant", "content": part}],
        "audio": audio,
        "stream": stream,
    } for part in _parts(text, stream=stream))
    if not stream:
        return await _buffered(client, key, requests)

    # 在发出响应头之前验证首个采样，确保鉴权等失败能正常展示。
    chunks = _pcm(client, key, requests)
    first = await anext(chunks)
    return _AudioStream(first, chunks)
