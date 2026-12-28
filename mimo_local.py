"""Reader3 电脑端保存的 MiMo 密钥和主动导入的复刻样本。"""
import base64
import hashlib
import json
import os
from contextlib import contextmanager
from pathlib import Path
import re
import struct
import tempfile
from typing import Literal

from fastapi import APIRouter, Form, HTTPException, Request, Response, UploadFile
from pydantic import BaseModel, ConfigDict, Field

from book_index_utils import file_lock, write_json_atomic
from mimo_tts import VOICES


KEY_FILE = Path("mimo-key.json")
SAMPLES = Path("tts_refs/mimo")
# 上游限制 Base64 后不超过 10 MB。
MAX_BYTES = 7_500_000
admin = APIRouter(prefix="/api/tts/mimo")


class Speech(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    engine: Literal["mimo"]
    text: str = Field(min_length=1, max_length=12000)
    mode: Literal["preset", "design", "clone"] = "preset"
    voice: str = Field(default="mimo_default", max_length=100)
    style: str = Field(default="", max_length=1000)
    sample: str = Field(default="", max_length=64)
    stream: bool = False


def _env_key():
    return os.environ.get("MIMO_API_KEY", "").strip()


def api_key():
    value = _env_key()
    if not value:
        try:
            value = json.loads(KEY_FILE.read_bytes())["api_key"]
        except (OSError, ValueError, TypeError, KeyError):
            return ""
    return value if isinstance(value, str) and re.fullmatch(r"[!-~]{1,512}", value) else ""


def _safe_library():
    try:
        return not SAMPLES.is_symlink() and SAMPLES.resolve() == SAMPLES.absolute()
    except (OSError, RuntimeError):
        return False


def _samples():
    if not _safe_library():
        return
    for path in sorted(SAMPLES.glob("*")):
        if (re.fullmatch(r"[a-f0-9]{64}-.+\.(wav|mp3)", path.name)
                and not path.is_symlink() and path.is_file()):
            yield path


def settings(config):
    voice = config.get("mimo", {}).get("voice")
    return {
        "configured": bool(api_key()), "from_env": bool(_env_key()),
        "voice": voice if voice in VOICES else "mimo_default", "voices": VOICES,
        "samples": [{"id": p.name[:64], "name": p.stem[65:]} for p in _samples()],
    }


def _desktop_only(request: Request):
    if (request.url.hostname not in {"localhost", "127.0.0.1", "::1"}
            or request.headers.get("origin") != f"{request.url.scheme}://{request.url.netloc}"):
        raise HTTPException(403, "请在电脑本机的朗读设置中操作")


@admin.post("/key")
async def set_key(request: Request):
    _desktop_only(request)
    if _env_key():
        raise HTTPException(409, "请通过电脑上的 MIMO_API_KEY 环境变量更换密钥")
    # 手工校验，避免校验错误在响应中回显密钥。
    try:
        value = (await request.json())["api_key"]
        if not isinstance(value, str) or (value != "" and not re.fullmatch(r"[!-~]{1,512}", value.strip())):
            raise ValueError
    except (ValueError, KeyError, TypeError):
        raise HTTPException(400, "密钥格式无效，请检查输入") from None
    try:
        if value:
            write_json_atomic(KEY_FILE, {"api_key": value.strip()})
        else:
            KEY_FILE.unlink(missing_ok=True)
    except OSError:
        raise HTTPException(500, "无法更新本机 MiMo 密钥") from None
    return {"configured": bool(value)}


def _valid_wav(data):
    # 部分录音含有 LIST、JUNK 等附加块，不能假定音频从第 44 字节起始。
    end = 8 + int.from_bytes(data[4:8], "little")
    if data[:4] != b"RIFF" or data[8:12] != b"WAVE" or end > len(data):
        return False
    pos, align = 12, 0
    while pos + 8 <= end:
        tag = data[pos:pos + 4]
        size = int.from_bytes(data[pos + 4:pos + 8], "little")
        pos += 8
        if pos + size > end:
            return False
        if tag == b"fmt " and size >= 16:
            encoding, channels, rate, _, align = struct.unpack_from("<HHIIH", data, pos)
            if not (encoding and channels and rate and align):
                return False
        elif tag == b"data":
            return align > 0 and size >= align and size % align == 0
        pos += size + (size & 1)
    return False


def _valid_mp3(data):
    # 跳过 ID3v2 标签，确认存在 MPEG Layer III 帧头。
    pos = 0
    if data.startswith(b"ID3"):
        if len(data) < 10 or max(data[6:10]) > 127:
            return False
        for byte in data[6:10]:
            pos = (pos << 7) | byte
        pos += 10
        if data[pos:pos + 3] == b"3DI":
            pos += 10
    return (len(data) > pos + 10 and data[pos] == 0xff and data[pos + 1] & 0xe6 == 0xe2
            and data[pos + 1] & 0x18 != 0x08 and data[pos + 2] & 0xf0 != 0xf0
            and data[pos + 2] & 0x0c != 0x0c)


def _audio_type(ext, data):
    if ext == ".wav" and _valid_wav(data):
        return "audio/wav"
    if ext == ".mp3" and _valid_mp3(data):
        return "audio/mpeg"
    raise HTTPException(400, "请选择有效的 WAV 或 MP3 音频")


@contextmanager
def _edit_library():
    # 不改动原始录音。对项目副本的检查、去重及写入须在同一次持锁期间完成。
    if not _safe_library() or Path(str(SAMPLES) + ".lock").is_symlink():
        raise HTTPException(409, "音色库不能使用链接目录")
    try:
        SAMPLES.mkdir(parents=True, exist_ok=True)
        with file_lock(SAMPLES):
            yield
    except OSError:
        raise HTTPException(500, "无法更新电脑上的 MiMo 音色库") from None


_INVALID_NAME = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


def _unique_name(name, sample_id):
    name = name.strip().strip(" .")
    if not name or len(name) > 40 or _INVALID_NAME.search(name):
        raise HTTPException(400, "请输入 1 至 40 字的音色名称，不能含有路径或特殊符号")
    used = {p.stem[65:].casefold() for p in _samples() if not p.name.startswith(sample_id)}
    candidate = name
    number = 1
    while candidate.casefold() in used:
        number += 1
        suffix = f" ({number})"
        candidate = name[:40 - len(suffix)] + suffix
    return candidate


def _verified_sample(sample_id):
    # 复刻、试听和管理同用内容校验，不读取或删除被其他文件替换的录音。
    if re.fullmatch(r"[a-f0-9]{64}", sample_id):
        try:
            for path in _samples():
                if path.name.startswith(sample_id) and path.stat().st_size <= MAX_BYTES:
                    data = path.read_bytes()
                    if hashlib.sha256(data).hexdigest() == sample_id:
                        return path, data
        except OSError:
            pass
    raise HTTPException(400, detail={"error_code": "MIMO_CONFIG_ERROR",
                                     "message": "样本不存在或已更改，请在电脑上重新选择或导入音色"})


@admin.post("/samples")
def add_sample(request: Request, file: UploadFile, name: str | None = Form(None)):
    _desktop_only(request)
    data = file.file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "样本过大，请选择不超过 7.5 MB 的音频")
    filename = Path((file.filename or "").replace("\\", "/"))
    ext = filename.suffix.lower()
    _audio_type(ext, data)
    digest = hashlib.sha256(data).hexdigest()
    with _edit_library():
        if any(p.name.startswith(digest) for p in _samples()):
            path, _ = _verified_sample(digest)
            return {"id": digest, "name": path.stem[65:]}
        if name is None:
            name = _INVALID_NAME.sub("_", filename.stem)[:40].strip(" .") or "音色"
        name = _unique_name(name, digest)
        target = SAMPLES / f"{digest}-{name}{ext}"
        if os.path.lexists(target):
            raise HTTPException(409, "同名文件已存在，请换一个名称")
        tmp = tempfile.NamedTemporaryFile(dir=SAMPLES, delete=False)
        pending = Path(tmp.name)
        try:
            with tmp:
                tmp.write(data)
            os.replace(pending, target)
        finally:
            pending.unlink(missing_ok=True)
    return {"id": digest, "name": name}


class SampleName(BaseModel):
    name: str


@admin.post("/samples/{sample_id}/rename")
def rename_sample(request: Request, sample_id: str, body: SampleName):
    _desktop_only(request)
    with _edit_library():
        path, _ = _verified_sample(sample_id)
        name = _unique_name(body.name, sample_id)
        target = SAMPLES / f"{sample_id}-{name}{path.suffix}"
        if path != target and os.path.lexists(target):
            raise HTTPException(409, "同名文件已存在，请换一个名称")
        if path.name != target.name:
            path.rename(target)
    return {"id": sample_id, "name": name}


@admin.post("/samples/{sample_id}/delete")
def delete_sample(request: Request, sample_id: str):
    _desktop_only(request)
    with _edit_library():
        path, _ = _verified_sample(sample_id)
        path.unlink()
    return {"id": sample_id}


@admin.post("/samples/{sample_id}/audio")
def sample_audio(request: Request, sample_id: str):
    _desktop_only(request)
    path, data = _verified_sample(sample_id)
    return Response(data, media_type=_audio_type(path.suffix, data),
                    headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


def sample_url(sample_id):
    path, data = _verified_sample(sample_id)
    mime = _audio_type(path.suffix, data)
    return f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
