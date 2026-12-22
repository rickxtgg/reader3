import copy
import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

import annotation_backup
import annotations
import reading_tools
from book_index_utils import write_json_atomic
from reading_positions import book_key
from tests import test_lan


DOWNLOAD = "/api/annotations/backup"
PREVIEW = "/api/annotations/restore/preview"
APPLY = "/api/annotations/restore/apply"


class BackupAccessTests(unittest.TestCase):
    def test_download_and_restore_remain_desktop_only_after_pairing(self):
        site = test_lan.LanTests()
        self.addCleanup(site.doCleanups)
        site.setUp()
        self.assertEqual(site.phone.get(DOWNLOAD).status_code, 401)
        for path in (PREVIEW, APPLY):
            self.assertEqual(site.phone.post(path, json={}).status_code, 401)
        site.pair()
        download = site.desktop.get(DOWNLOAD)
        self.assertEqual(download.status_code, 200)
        payload = {"backup": download.json()}
        preview = site.desktop.post(PREVIEW, json=payload)
        self.assertEqual(preview.status_code, 200)
        approved = {**payload, "token": preview.json()["token"]}
        self.assertEqual(site.desktop.post(APPLY, json=approved).status_code, 200)
        for client in (site.phone, site.pc):
            self.assertEqual(client.get(DOWNLOAD).status_code, 404)
            self.assertEqual(client.post(PREVIEW, json=payload).status_code, 404)
            self.assertEqual(client.post(APPLY, json=approved).status_code, 404)


class AnnotationBackupTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "annotations.json"
        target = patch.object(reading_tools, "ANNOTATIONS_FILE", self.path)
        target.start()
        self.addCleanup(target.stop)
        app = FastAPI()
        annotation_backup.install(app)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.book = SimpleNamespace(spine=[SimpleNamespace(title="望月", href="moon.xhtml")])
        self.key = "private-shelf|book_data|copy-1"
        self.hashed = book_key(self.key)
        self.ref = dict(book_id="book_data", directory="private-shelf", progress_key=self.key)

    def create(self, key=None, **changes):
        row = dict(kind="highlight", chapter_index=0, chapter_href="moon.xhtml",
                   quote="看🌙", start=7, end=10, prefix="抬头", suffix="。", scroll=0.3,
                   color="green", note="记一笔")
        request = annotations.Create(**self.ref, **{**row, **changes})
        return annotations.create(self.path, key or self.key, self.book, request)

    def delete(self, row):
        data = annotations.Remove(**self.ref, id=row["id"], version=row["version"])
        return annotations.remove(self.path, self.key, data)

    def items(self):
        return annotations.list_items(self.path, self.key, self.book)

    def download(self):
        response = self.client.get(DOWNLOAD)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.headers["content-type"], "application/json")
        self.assertRegex(response.headers["content-disposition"],
                         r'^attachment; filename="reader3-annotations-\d{4}-\d{2}-\d{2}\.json"$')
        self.assertNotIn("private-shelf", response.text)
        return response.json()

    def preview(self, backup):
        response = self.client.post(PREVIEW, json={"backup": backup})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        result = response.json()
        self.assertRegex(result["token"], r"^[a-f0-9]{64}$")
        return result

    def apply(self, backup, plan):
        response = self.client.post(APPLY, json={"backup": backup, "token": plan["token"]})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json(), {key: value for key, value in plan.items() if key != "token"})

    def test_empty_library_can_be_exported_and_does_not_create_a_data_file(self):
        backup = self.download()
        self.assertEqual(backup, {"format": "reader3.annotations", "version": 1, "records": {}})
        plan = self.preview(backup)
        self.assertEqual(plan["total"], 0)
        self.apply(backup, plan)
        self.assertFalse(self.path.exists())

    def test_round_trip_includes_off_shelf_books_and_preserves_original_anchors(self):
        row = self.create(note="原样保存 <script>\n🌙")
        other = book_key("private-shelf|book_data|off-shelf")
        mark = self.create("private-shelf|book_data|off-shelf", kind="bookmark")
        backup = self.download()
        self.assertEqual(backup["records"], {self.hashed: [row], other: [mark]})
        self.path.unlink()
        plan = self.preview(backup)
        self.assertEqual((plan["books"], plan["total"], plan["added"]), (2, 2, 2))
        self.assertFalse(self.path.exists())
        self.apply(backup, plan)
        restored = self.download()["records"]
        for key, original in [(self.hashed, row), (other, mark)]:
            current, = restored[key]
            self.assertNotEqual(current["id"], original["id"])
            self.assertEqual(current, {**original, "id": current["id"]})
        with self.assertRaises(HTTPException) as error:
            self.delete(row)
        self.assertEqual(error.exception.status_code, 404)
        unchanged = self.preview(backup)
        self.assertEqual((unchanged["added"], unchanged["duplicates"], unchanged["conflicts"]), (0, 2, 0))
        with patch.object(annotations, "save_records", side_effect=AssertionError("unnecessary write")):
            self.apply(backup, unchanged)

    def test_only_missing_rows_are_restored_and_existing_edits_win(self):
        removed = self.create(kind="bookmark")
        unchanged = self.create()
        edited = self.create(start=1, end=4)
        backup = self.download()
        self.delete(removed)
        data = annotations.Edit(**self.ref, id=edited["id"], version=edited["version"],
                                note="来自另一台设备的新内容", color="blue")
        latest = annotations.edit(self.path, self.key, self.book, data)
        extra = self.create(start=20, end=23)
        before = self.path.read_bytes()
        plan = self.preview(backup)
        self.assertEqual((plan["added"], plan["duplicates"], plan["conflicts"]), (1, 1, 1))
        self.assertEqual(self.path.read_bytes(), before)
        self.apply(backup, plan)
        rows = self.items()
        self.assertEqual(rows[:3], [extra, latest, unchanged])
        self.assertEqual(rows[3], {**removed, "id": rows[3]["id"]})

    def test_selection_deduplication_matches_creation_including_image_only_bookmarks(self):
        first = self.create()
        mark = self.create(kind="bookmark", quote="", prefix="", suffix="", start=0, end=0)
        backup = self.download()
        backup["records"][self.hashed] = [
            {**first, "id": "0" * 32, "scroll": 0.7},
            {**first, "id": "1" * 32, "color": "pink"},
            {**first, "start": 1, "end": 4},
            {**mark, "id": "3" * 32, "scroll": 1},
            {**mark, "id": "4" * 32, "scroll": 1},
        ]
        plan = self.preview(backup)
        self.assertEqual((plan["added"], plan["duplicates"], plan["conflicts"]), (1, 2, 2))
        self.apply(backup, plan)
        self.assertEqual(len(self.items()), 3)
        self.assertIn(first, self.items())
        self.assertIn(mark, self.items())

    def test_preview_approval_binds_all_backup_fields_and_current_file_revision(self):
        row = self.create()
        backup = self.download()
        self.delete(row)
        plan = self.preview(backup)
        changed = copy.deepcopy(backup)
        changed["records"][self.hashed][0]["prefix"] = "变更"
        for data in (dict(backup=changed, token=plan["token"]), dict(backup=backup, token="0" * 64)):
            self.assertEqual(self.client.post(APPLY, json=data).status_code, 409)
        self.assertEqual(self.items(), [])
        recent = self.create(kind="bookmark")
        payload = dict(backup=backup, token=plan["token"])
        self.assertEqual(self.client.post(APPLY, json=payload).status_code, 409)
        payload["token"] = self.preview(backup)["token"]
        write_json_atomic(self.path, self.download()["records"])
        self.assertEqual(self.client.post(APPLY, json=payload).status_code, 409)
        self.assertEqual(self.items(), [recent])

    def test_concurrent_confirmation_adds_once(self):
        row = self.create()
        backup = self.download()
        self.delete(row)
        payload = dict(backup=backup, token=self.preview(backup)["token"])
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(lambda _: self.client.post(APPLY, json=payload).status_code, range(2)))
        self.assertCountEqual(outcomes, [200, 409])
        self.assertEqual(len(self.items()), 1)

    def test_malformed_backups_and_unknown_fields_never_echo_notes_or_write(self):
        secret = "private-message"
        row = self.create(note=secret)
        backup = self.download()
        contents = self.path.read_bytes()
        cases = [
            {**backup, "version": version} for version in (True, "1", 2)
        ] + [
            {**backup, "format": "wrong"}, {**backup, "path": secret},
            {**backup, "records": {"invalid": [row]}}, {**backup, "records": {self.hashed: [row, row]}},
            *({**backup, "records": {self.hashed: [{**row, **change}]}} for change in (
                dict(color="violet"), dict(end=9), dict(version=0), dict(note="甲" * 5001),
                dict(unknown=secret), dict(scroll=2), dict(id="x" * 32))),
        ]
        for data in cases:
            response = self.client.post(PREVIEW, json={"backup": data})
            self.assertEqual(response.status_code, 422)
            self.assertNotIn(secret, response.text)
        for route, data in [(PREVIEW, {"backup": backup, "token": "1" * 64}),
                            (APPLY, {"backup": backup}), (APPLY, {"backup": backup, "token": secret})]:
            response = self.client.post(route, json=data)
            self.assertEqual(response.status_code, 422)
            self.assertNotIn(secret, response.text)
        encoded = json.dumps(backup)
        for data in (f'{{"backup":{encoded},"backup":{encoded}}}', '{"backup":'):
            response = self.client.post(PREVIEW, content=data, headers={"content-type": "application/json"})
            self.assertEqual(response.status_code, 422)
            self.assertNotIn(secret, response.text)
        self.assertEqual(self.client.post(PREVIEW, content=encoded).status_code, 415)
        self.assertEqual(self.path.read_bytes(), contents)

    def test_corruption_or_failed_atomic_replace_cannot_modify_existing_records(self):
        kept = self.create()
        row = self.create(kind="bookmark")
        backup = self.download()
        self.delete(row)
        payload = dict(backup=backup, token=self.preview(backup)["token"])
        with patch("book_index_utils.os.replace", side_effect=PermissionError("busy")):
            self.assertEqual(self.client.post(APPLY, json=payload).status_code, 503)
        self.assertEqual(self.items(), [kept])
        self.path.write_bytes(b'{"partial":')
        self.assertEqual(self.client.get(DOWNLOAD).status_code, 503)
        self.assertEqual(self.client.post(PREVIEW, json={"backup": backup}).status_code, 503)
        self.assertEqual(self.client.post(APPLY, json=payload).status_code, 503)
        self.assertEqual(self.path.read_bytes(), b'{"partial":')
