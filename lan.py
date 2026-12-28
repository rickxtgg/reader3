"""独立的局域网入口：电脑仅在回环地址配对，移动设备只访问已入库的书。"""
import argparse
import ipaddress
import os
import secrets
import socket
import subprocess
import time
from pathlib import Path
from urllib.parse import quote

import segno
import uvicorn
from fastapi import FastAPI, Form, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse, Response
from pydantic import BaseModel, Field
from starlette.datastructures import MutableHeaders

import server
import reading_positions
import reading_tools
from reading_positions import book_key as public_key

PORT = 8124
LOCAL = "127.0.0.1"
COOKIE = "reader3_lan"
LIFETIME = 12 * 3600
PRIVATE = [ipaddress.ip_network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")]


def private_interface(value: str):
    interface = ipaddress.IPv4Interface(value)
    if not any(interface.network.subnet_of(net) for net in PRIVATE) or interface.network.prefixlen > 30:
        raise ValueError("请指定局域网 IPv4 地址和子网前缀，例如 192.168.1.3/24")
    return interface


def detect_interface():
    if os.name != "nt":
        raise ValueError("请使用 --interface 指定局域网地址和子网前缀")
    # 只考虑有 IPv4 网关且 Windows 标记为专用的网卡，忽略 WSL 等虚拟交换机。
    script = """
    $ErrorActionPreference = 'Stop'
    Get-NetIPConfiguration | Where-Object {
        $_.IPv4DefaultGateway -and $_.NetProfile.NetworkCategory -eq 'Private'
    } | ForEach-Object {
        $_.IPv4Address | ForEach-Object { "$($_.IPAddress)/$($_.PrefixLength)" }
    }
    """
    output = subprocess.check_output(["powershell.exe", "-NoProfile", "-Command", script], timeout=25)
    choices = []
    for line in output.decode("ascii", errors="replace").splitlines():
        try:
            choices.append(private_interface(line.strip()))
        except ValueError:
            continue
    if len(choices) != 1:
        raise ValueError("未找到唯一的专用网络，请核对网卡或使用 --interface 明确指定局域网地址和前缀")
    return choices[0]


class Pairing:
    def __init__(self):
        self.sessions = {}
        self.failures = {}
        self.rotate()

    def rotate(self):
        self.pin = f"{secrets.randbelow(1_000_000):06d}"
        self.token = secrets.token_urlsafe(32)
        self.deadline = time.monotonic() + 300

    def refresh(self):
        now = time.monotonic()
        if now >= self.deadline:
            self.rotate()
        self.sessions = {key: expiry for key, expiry in self.sessions.items() if expiry > now}
        self.failures = {ip: row for ip, row in self.failures.items() if row[1] > now}

    def accept(self, ip, code):
        self.refresh()
        count, deadline = self.failures.get(ip, (0, time.monotonic() + 60))
        if count >= 5:
            return "尝试次数过多，请稍后再试。"
        if not code.isascii() or not (secrets.compare_digest(code, self.pin) or
                                      secrets.compare_digest(code, self.token)):
            self.failures[ip] = count + 1, deadline
            return "配对码不正确或已过期，请查看电脑上的新配对码。"
        self.failures.pop(ip, None)
        return None


class Catalog:
    """移动端只提交目录代号，磁盘路径从当前书库取得。"""
    def __init__(self):
        self.revision = None
        self.entries = {}

    def refresh(self):
        self.revision = server._shelf_revision()
        books = server.scan_all_books()
        self.entries = {(b["id"], public_key(b["progress_key"])): b for b in books}
        return [{**book, "location": key, "progress_key": key, "legacy_progress": False}
                for (_, key), book in self.entries.items()]

    def find(self, book_id, key):
        if self.revision != server._shelf_revision():
            self.refresh()
        item = self.entries.get((book_id, key))
        if not item:
            raise HTTPException(404, "书籍未找到，请刷新书库")
        return item

    def load(self, book_id, key):
        item = self.find(book_id, key)
        book = server.load_book_cached(book_id, item["location"], fallback=False)
        if not book:
            raise HTTPException(404, "书籍未找到")
        if item["progress_key"] != server._progress_storage_key(book_id, item["location"]):
            raise HTTPException(409, "书籍已变更，请刷新书库")
        return item, book


class Progress(BaseModel):
    book_id: str
    directory: str
    progress_key: str
    chapter_index: int = Field(ge=0)
    paragraph_index: int = Field(ge=0)
    chapter_href: str


def create_app(interface):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=server.lifespan)
    pairing = Pairing()
    catalog = Catalog()
    host = f"{interface.ip}:{PORT}"
    url = f"http://{host}/"
    server.install_assets(app)

    def check_access(request: Request):
        peer = ipaddress.ip_address(request.client.host)
        local = request.scope["server"][0] == LOCAL
        address = f"{LOCAL}:{PORT}" if local else host
        valid_peer = peer.is_loopback if local else peer in interface.network
        if request.headers.get("host") != address or not valid_peer:
            return Response(status_code=403)
        if request.method == "POST" and request.headers.get("origin") != "http://" + address:
            return Response(status_code=403)
        path = request.url.path
        request.state.admin = local
        pairing.refresh()
        request.state.session = request.cookies.get(COOKIE)
        public = {"/", "/static/css/theme.css", "/static/css/pair.css", "/favicon.ico"}
        if local and path not in public | {"/reset", "/stop"}:
            return Response(status_code=404)
        if not local:
            if path in {"/reset", "/stop"}:
                return Response(status_code=404)
            if path not in public | {"/pair"} and request.state.session not in pairing.sessions:
                if request.method == "GET" and path.startswith("/read/"):
                    return RedirectResponse("/", status_code=303)
                return Response(status_code=401)

    def set_headers(headers, path):
        if not path.startswith("/static/") or "Cache-Control" not in headers:
            headers["Cache-Control"] = "no-store"
        headers["Referrer-Policy"] = "same-origin"
        headers["X-Content-Type-Options"] = "nosniff"
        headers["X-Frame-Options"] = "DENY"
        headers.setdefault("Content-Security-Policy", (
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; "
            "form-action 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
            "script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https:; font-src 'self' https:"
            if not path.endswith(".svg") else "default-src 'none'; style-src 'unsafe-inline'; sandbox"
        ))

    def guard(app):
        # 只修改响应头，直接传递正文。重新包装流式响应会在上游断流时补发正常结束帧，
        # 使配对设备误将半段音频当作完整 WAV 缓存。
        async def guarded(scope, receive, send):
            if scope["type"] != "http":
                return await app(scope, receive, send)
            request = Request(scope)
            rejection = check_access(request)
            if rejection is not None:
                return await rejection(scope, receive, send)

            async def forward(message):
                if message["type"] == "http.response.start":
                    set_headers(MutableHeaders(scope=message), request.url.path)
                await send(message)

            await app(scope, receive, forward)
        return guarded

    app.add_middleware(guard)

    def pair_page(request, error=None):
        context = {"admin": request.state.admin, "url": url, "error": error}
        if request.state.admin:
            qr = segno.make_qr(url + "#" + pairing.token).svg_data_uri(scale=6)
            context.update(qr=qr, pin=pairing.pin, devices=len(pairing.sessions),
                           remaining=max(1, int(pairing.deadline - time.monotonic()) + 1))
        return server.templates.TemplateResponse(request, "pair.html", context)

    @app.get("/")
    async def home(request: Request):
        if request.state.admin or request.state.session not in pairing.sessions:
            return pair_page(request)
        books = catalog.refresh()
        return await server.render_library(request, {
            "lan": True, "books": books, "library_revision": catalog.revision, "directories_config": [],
        })

    @app.post("/pair")
    async def pair(request: Request, code: str = Form(..., max_length=64)):
        error = pairing.accept(request.client.host, code.strip())
        if error:
            return pair_page(request, error)
        key = secrets.token_urlsafe(32)
        pairing.sessions.pop(request.state.session, None)
        pairing.sessions[key] = time.monotonic() + LIFETIME
        response = RedirectResponse("/", status_code=303)
        response.set_cookie(COOKIE, key, httponly=True, samesite="strict", max_age=LIFETIME)
        return response

    @app.post("/logout")
    async def logout(request: Request):
        pairing.sessions.pop(request.state.session, None)
        response = RedirectResponse("/", status_code=303)
        response.delete_cookie(COOKIE)
        return response

    @app.post("/reset")
    async def reset(request: Request):
        if not request.state.admin:
            raise HTTPException(403)
        pairing.sessions.clear()
        pairing.rotate()
        return RedirectResponse("/", status_code=303)

    @app.post("/stop")
    async def stop(request: Request):
        if not request.state.admin:
            raise HTTPException(403)
        pairing.sessions.clear()
        app.state.runner.should_exit = True
        return HTMLResponse('<meta charset="utf-8"><p>局域网共享已停止，可关闭此页。</p>')

    app.get("/favicon.ico")(server.favicon)

    @app.get("/read/{book_id}")
    async def start(request: Request, book_id: str, directory: str = Query(alias="dir")):
        _, book = catalog.load(book_id, directory)
        params = request.query_params
        chapter = 0
        if "resume_chapter" in params:
            try:
                idx = server._progress_index(params["resume_chapter"])
                chapter = server._resolve_progress_chapter(book, idx, params.get("resume_href")) or 0
            except ValueError:
                pass
        target = f"/read/{quote(book_id, safe='')}/{chapter}?dir={directory}"
        if params.get("from_start") == "1":
            target += "&from_start=1"
        return RedirectResponse(target, status_code=302)

    @app.get("/read/{book_id}/images/{image_name}")
    async def image(book_id: str, image_name: str, directory: str = Query(alias="dir")):
        item = catalog.find(book_id, directory)
        root = (Path(item["location"]) / book_id).resolve()
        if server._valid_folder_name(image_name) and ":" not in image_name and Path(image_name).suffix.lower() in server.IMAGE_SUFFIXES:
            for folder in (root / "images", root):
                file = (folder / image_name).resolve()
                if file.is_relative_to(root) and file.is_file():
                    return FileResponse(file)
        raise HTTPException(404, "图片未找到")

    @app.get("/read/{book_id}/{chapter_index}")
    async def chapter(request: Request, book_id: str, chapter_index: int, directory: str = Query(alias="dir")):
        item, book = catalog.load(book_id, directory)
        config = server._current_config()["tts"]
        settings = {"lan": True, "default_engine": config.get("default_engine", "mimo"),
                    "preload_count": 2, "mimo": server.mimo_local.settings(config)}
        return server.render_chapter(request, book, book_id, chapter_index, directory, directory, settings,
                                     lan=True, storage_key=item["progress_key"])

    def resolve_book(data):
        if data.progress_key != data.directory:
            raise HTTPException(409, "书籍已变更")
        item, book = catalog.load(data.book_id, data.directory)
        return item["progress_key"], book, item["location"]

    reading_tools.install(app, resolve_book, server.notebook_shelf, lan=True)

    @app.get("/api/reading-position")
    async def positions(device_id: reading_positions.DeviceID):
        if catalog.revision != server._shelf_revision():
            catalog.refresh()
        return server.list_reading_positions(device_id, catalog.entries.values(), lan=True)

    @app.post("/api/reading-position")
    async def update_position(data: reading_positions.Update):
        key, book, directory = resolve_book(data)
        return server.store_reading_position(data, book, directory, key)

    @app.get("/api/progress")
    async def progress(book_id: str, directory: str, progress_key: str):
        item = catalog.find(book_id, directory)
        if progress_key != directory:
            raise HTTPException(409)
        return server.get_reading_progress(book_id, item["location"], item["progress_key"]) or {}

    @app.post("/api/progress")
    async def save(data: Progress):
        item, book = catalog.load(data.book_id, data.directory)
        index = server._resolve_progress_chapter(book, data.chapter_index, data.chapter_href)
        if data.progress_key != data.directory or index is None:
            raise HTTPException(409, "书籍已变更")
        server.set_reading_progress(data.book_id, index, data.paragraph_index, item["location"],
                                    book.spine[index].href, storage_key=item["progress_key"])
        return {"success": True}

    app.post("/api/tts/speak")(server.speak_mimo)

    @app.get("/api/tts/speak")
    async def speak(text: str = Query(min_length=1, max_length=12000), engine: str = Query(...),
                    speed_factor: float | None = Query(None, ge=0.5, le=2)):
        if engine not in server.TTS_HANDLERS:
            raise HTTPException(400, "未知朗读引擎")
        params = {}
        if engine == "gptsovits":
            params.update(media_type="wav", speed_factor=speed_factor)
        try:
            return await server.TTS_HANDLERS[engine](text, server._current_config()["tts"], **params)
        except (HTTPException, ValueError) as exc:
            # 上游错误有时包含电脑路径或服务地址。
            detail = exc.detail if isinstance(exc, HTTPException) else {}
            code = detail.get("error_code") if isinstance(detail, dict) else None
            server._raise_tts_http_error(502, code or "TTS_ERROR", "请检查电脑端的朗读服务和语音配置")

    return app


def main():
    parser = argparse.ArgumentParser(description="Reader3 局域网阅读")
    parser.add_argument("--interface", help="IPv4 地址及前缀，例如 192.168.1.3/24")
    args = parser.parse_args()
    try:
        interface = private_interface(args.interface) if args.interface else detect_interface()
    except (ValueError, subprocess.SubprocessError) as exc:
        parser.error(str(exc))
    app = create_app(interface)
    runner = uvicorn.Server(uvicorn.Config(app, proxy_headers=False, access_log=False))
    app.state.runner = runner
    with socket.socket() as local, socket.socket() as shared:
        local.bind((LOCAL, PORT))
        shared.bind((str(interface.ip), PORT))
        print(f"电脑配对页 http://{LOCAL}:{PORT}/\n手机访问 http://{interface.ip}:{PORT}/", flush=True)
        runner.run(sockets=[local, shared])


if __name__ == "__main__":
    main()
