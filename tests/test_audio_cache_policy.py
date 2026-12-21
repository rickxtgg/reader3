import asyncio
import base64
import json
import os
import stat
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient

from tests.support import load_test_server


CACHE = "/api/tts/cache"
MB = 1024 ** 2


class AudioCachePolicyTests(unittest.TestCase):
    def setUp(self):
        self.server = load_test_server()
        self.policy = self.server.audio_cache_policy
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cache = Path(temp.name) / "cache"
        directory = patch.object(self.server, "AUDIO_CACHE_DIR", self.cache)
        directory.start()
        self.addCleanup(directory.stop)
        self.client = TestClient(self.server.app)
        self.addCleanup(self.client.close)

    def entry(self, key, size, age_days):
        self.cache.mkdir(exist_ok=True)
        path = self.server.get_audio_cache_path(key)
        with path.open("wb") as audio:
            audio.write(b"ID3")
            audio.truncate(size)
        ts = time.time() - age_days * 86400
        os.utime(path, (ts, ts))
        return path

    def preview(self, limit, days=0):
        plan = {"max_mb": limit, "older_days": days}
        response = self.client.post(CACHE + "/preview", json=plan)
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertEqual({key: result[key] for key in plan}, plan)
        return result, {**plan, "token": result["token"]}

    def confirm(self, data):
        response = self.client.post(CACHE + "/apply", json=data)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["success"])
        return response.json()

    def save(self, key, size):
        audio = b"ID3" + bytes(size - 3)
        return self.client.post(CACHE, json={"cache_key": key, "audio_data": base64.b64encode(audio).decode()})

    def stats(self):
        return self.client.get(CACHE + "/stats").json()

    def test_default_preview_does_not_create_directory_and_unlimited_saves_do_not_scan(self):
        self.assertEqual(self.stats()["max_mb"], 0)
        plan, _ = self.preview(1, 7)
        self.assertEqual((plan["count"], plan["remove_count"]), (0, 0))
        self.assertFalse(self.cache.exists())
        with patch.object(self.policy, "_entries", side_effect=AssertionError("unbounded save scanned cache")):
            self.assertEqual(self.save("one", 30).status_code, 200)
            self.assertEqual(self.save("two", 50).status_code, 200)
        self.assertEqual(self.stats()["total_size"], 80)
        self.assertFalse((self.cache / "policy.json").exists())

    def test_combined_preview_and_apply_cleanup_with_age_only_applied_once(self):
        old = self.entry("old", 100, 20)
        middle = self.entry("middle", 40, 4)
        new = self.entry("new", MB - 20, 2)
        plan, data = self.preview(1, 10)
        self.assertEqual((plan["count"], plan["total_size"]), (3, MB + 120))
        self.assertEqual((plan["remove_count"], plan["remove_size"]), (2, 140))
        self.assertEqual(self.stats()["count"], 3)
        self.assertEqual(self.stats()["max_mb"], 0)
        applied = self.confirm(data)
        self.assertEqual((applied["count"], applied["total_size"]), (1, MB - 20))
        self.assertEqual((applied["remove_count"], applied["remove_size"]), (2, 140))
        self.assertTrue(new.exists())
        self.assertFalse(old.exists() or middle.exists())
        self.assertEqual(json.loads((self.cache / "policy.json").read_text()), {"max_mb": 1})
        old = self.entry("old", 10, 20)
        self.assertEqual(self.save("extra", 10).status_code, 200)
        self.assertTrue(old.exists())
        self.assertEqual(self.stats()["total_size"], MB)
        self.assertEqual(self.client.delete(CACHE).status_code, 200)
        self.assertEqual(self.stats()["max_mb"], 1)

    def test_changed_plan_or_same_size_replacement_requires_new_preview(self):
        target = self.entry("old", 64, 20)
        _, data = self.preview(1, 10)
        for changes in ({"older_days": 1}, {"max_mb": 0}, {"token": "a" * 64}):
            response = self.client.post(CACHE + "/apply", json={**data, **changes})
            self.assertEqual(response.status_code, 409)
        replacement = self.entry("replacement", 64, 20)
        original = target.stat().st_mtime_ns
        os.utime(replacement, ns=(original, original))
        os.replace(replacement, target)
        self.assertEqual(self.client.post(CACHE + "/apply", json=data).status_code, 409)
        self.assertTrue(target.exists())
        self.assertEqual(self.stats()["max_mb"], 0)
        _, data = self.preview(1, 10)
        self.confirm(self.preview(2)[1])
        self.assertEqual(self.client.post(CACHE + "/apply", json=data).status_code, 409)
        self.assertTrue(target.exists())
        self.assertEqual(self.stats()["max_mb"], 2)

    def test_changed_age_boundary_cannot_silently_expand_deletion(self):
        target = self.entry("old", 16, 6)
        _, data = self.preview(0, 7)
        later = time.time_ns() + 2 * 86400 * 10**9
        with patch.object(self.policy.time, "time_ns", return_value=later):
            self.assertEqual(self.client.post(CACHE + "/apply", json=data).status_code, 409)
        self.assertTrue(target.exists())

    def test_limit_is_enforced_on_new_writes_replacements_and_oversize_skips(self):
        self.confirm(self.preview(1)[1])
        oldest = self.entry("old", MB // 2, 4)
        other = self.entry("other", MB // 2, 2)
        self.assertEqual(self.save("fresh", 25).status_code, 200)
        self.assertFalse(oldest.exists())
        self.assertTrue(other.exists())
        self.assertEqual(self.save("fresh", MB // 2).status_code, 200)
        self.assertEqual(self.stats()["total_size"], MB)
        self.assertFalse(self.save("fresh", MB + 1).json()["cached"])
        self.assertTrue(other.exists())
        self.assertEqual(self.server.get_audio_cache_path("fresh").stat().st_size, MB // 2)
        self.confirm(self.preview(0)[1])
        self.assertEqual(self.save("fresh", MB + 1).status_code, 200)
        self.assertTrue(other.exists())
        self.assertEqual(self.stats()["total_size"], MB + 1 + MB // 2)

    def test_new_audio_evicts_in_the_same_order_as_the_preview(self):
        self.confirm(self.preview(1)[1])
        oldest = self.entry("old", MB // 8, 4)
        other = self.entry("other", MB * 3 // 4, 2)
        self.assertEqual(self.save("fresh", MB // 2).status_code, 200)
        # 中间一条本身没有超限，不能仅因为剩余空间不足而跳过更早的音频。
        self.assertFalse(oldest.exists() or other.exists())
        self.assertEqual(self.stats()["total_size"], MB // 2)

    def test_cleanup_ignores_directories_unknown_files_and_active_reads(self):
        target = self.entry("old", 12, 10)
        other = self.cache / "notes.wav"
        other.write_bytes(b"keep")
        directory = self.cache / ("f" * 32 + ".wav")
        directory.mkdir()
        temp = self.cache / ".pending"
        temp.write_bytes(b"ignored")

        async def in_flight():
            response = await self.server.get_audio_cache("old")
            self.assertEqual(self.stats()["count"], 1)
            result = self.confirm(self.preview(0, 7)[1])
            self.assertEqual(result["remove_count"], 1)
            self.assertFalse(target.exists())
            messages = []

            async def send(message):
                messages.append(message)

            await response({"method": "GET", "headers": []}, None, send)
            self.assertEqual(b"".join(m["body"] for m in messages[1:]), b"ID3" + bytes(9))

        asyncio.run(in_flight())
        self.assertTrue(directory.is_dir())
        self.assertEqual(other.read_bytes(), b"keep")
        self.assertEqual(temp.read_bytes(), b"ignored")
        self.assertFalse(list(self.cache.glob(".read-*")))

    def test_symlink_candidates_are_excluded_even_when_named_like_cached_audio(self):
        self.cache.mkdir()
        target = self.cache.parent / "unrelated.wav"
        target.write_bytes(b"ID3original")
        link = self.server.get_audio_cache_path("link")
        try:
            link.symlink_to(target)
        except OSError as exc:
            if getattr(exc, "winerror", None) != 1314:
                raise
            # 普通 Windows 账户可能没有创建符号链接的权限。此时只模拟重解析点属性，
            # 仍通过真实扫描、保存、清空接口验证该目录项始终被排除。
            link.write_bytes(b"x" * 137)
            original = self.policy._link

            def reparse(info):
                if stat.S_ISREG(info.st_mode) and info.st_size == 137:
                    info = SimpleNamespace(st_mode=info.st_mode, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
                return original(info)

            attributes = patch.object(self.policy, "_link", reparse)
            attributes.start()
            self.addCleanup(attributes.stop)
        self.assertEqual(self.stats()["count"], 0)
        self.assertEqual(self.client.get(CACHE, params={"cache_key": "link"}).status_code, 503)
        self.assertEqual(self.save("link", 36).status_code, 503)
        self.confirm(self.preview(1, 1)[1])
        self.assertEqual(self.client.delete(CACHE).status_code, 200)
        self.assertTrue(link.is_symlink() or link.read_bytes() == b"x" * 137)
        self.assertEqual(target.read_bytes(), b"ID3original")

    def test_invalid_policy_or_failed_policy_write_preserves_audio(self):
        target = self.entry("old", 20, 15)
        _, data = self.preview(1, 7)
        with patch.object(self.policy, "write_json_atomic", side_effect=PermissionError()):
            self.assertEqual(self.client.post(CACHE + "/apply", json=data).status_code, 503)
        self.assertTrue(target.exists())
        file = self.cache / "policy.json"
        file.write_text('{"max_mb":-42}')
        self.assertEqual(self.client.post(CACHE + "/apply", json=data).status_code, 503)
        self.assertEqual(self.save("new", 20).status_code, 503)
        self.assertEqual(file.read_text(), '{"max_mb":-42}')
        self.assertEqual(target.stat().st_size, 20)

    def test_invalid_limits_and_missing_confirmation_are_rejected(self):
        for data in ({"max_mb": -1}, {"max_mb": 1.2}, {"max_mb": "4"}, {"older_days": True},
                     {"older_days": 36501}, {"max_mb": 1048577}, {"older_days": -1}, {"unknown": 1}):
            body = {"max_mb": 1, "older_days": 0, **data}
            self.assertEqual(self.client.post(CACHE + "/preview", json=body).status_code, 422)
        self.assertEqual(self.client.post(CACHE + "/apply", json={"max_mb": 1, "older_days": 0}).status_code, 422)
        self.assertFalse(self.cache.exists())

    def test_competing_writes_share_one_budget(self):
        self.confirm(self.preview(1)[1])
        payload = b"ID3" + bytes(MB // 4 - 3)
        paths = [self.server.get_audio_cache_path(str(i)) for i in range(9)]
        with ThreadPoolExecutor(max_workers=3) as pool:
            self.assertTrue(all(pool.map(lambda path: self.policy.save(path, payload), paths)))
        self.assertEqual(self.stats()["total_size"], MB)
        self.assertEqual(self.stats()["count"], 4)
