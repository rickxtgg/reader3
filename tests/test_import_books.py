import hashlib
import io
import json
import os
import tempfile
import unittest
from threading import Barrier
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from bs4 import BeautifulSoup
from ebooklib import epub
from fastapi.testclient import TestClient

import reader3
from tests.support import load_test_server


def make_epub(path, title, body, image=b"image", identifier=None, image_name="图.png"):
    book = epub.EpubBook()
    book.set_identifier(identifier or title)
    book.set_title(title)
    book.set_language("zh")
    chapter = epub.EpubHtml(title=title, file_name="chapter.xhtml")
    chapter.content = f'<p>{body}</p><img src="{image_name}"/>'
    book.add_item(chapter)
    media = "image/jpeg" if image_name.endswith(".jpg") else "image/png"
    book.add_item(epub.EpubItem(uid="image", file_name=image_name, media_type=media, content=image))
    book.toc = [chapter]
    book.spine = [chapter]
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    epub.write_epub(str(path), book)


class ImportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.library = self.root / "library"
        self.library.mkdir()
        original_cwd = os.getcwd()
        self.addCleanup(os.chdir, original_cwd)
        os.chdir(self.root)
        server = load_test_server()
        self.server = server
        config = server._merge_config_defaults({"book_directories": [str(self.library)]})
        server.write_json_atomic(self.root / "config.json", config)
        settings = patch.multiple(server, CONFIG=config, IMPORT_JOBS={}, _config_version=None,
                                  _book_cache=server.OrderedDict())
        settings.start()
        self.addCleanup(settings.stop)

    def test_failed_reimport_keeps_previous_publication(self):
        source = self.root / "book.epub"
        out = self.library / "book_data"
        make_epub(source, "Old", "first revision")
        reader3.process_epub(str(source), str(out))
        before = (out / "book.json").read_bytes()
        make_epub(source, "New", "second revision")
        with patch.object(reader3, "save_to_json", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                reader3.process_epub(str(source), str(out))
        self.assertEqual((out / "book.json").read_bytes(), before)
        self.assertEqual({p for p in self.library.iterdir() if p.is_dir()}, {out})

    def test_rename_failure_rolls_back_existing_directory(self):
        source = self.root / "book.epub"
        out = self.library / "book_data"
        make_epub(source, "Old", "chapter")
        reader3.process_epub(str(source), str(out))
        original = (out / "book.json").read_bytes()
        rename = os.rename

        def fail_publish(src, dst):
            if Path(src).name == "book" and Path(dst) == out:
                raise OSError("publication interrupted")
            return rename(src, dst)

        make_epub(source, "New", "chapter")
        with patch.object(reader3.os, "rename", side_effect=fail_publish), self.assertRaises(OSError):
            reader3.process_epub(str(source), str(out))
        self.assertEqual((out / "book.json").read_bytes(), original)
        self.assertEqual({p for p in self.library.iterdir() if p.is_dir()}, {out})

    def test_legacy_same_name_checks_text_and_images_without_changing_old_book(self):
        source = self.root / "old-book.epub"
        out = self.library / "oldbook_data"
        make_epub(source, "oldbook", "first revision")
        reader3.process_epub(str(source), str(out))
        index_path = out / "index.json"
        index = json.loads(index_path.read_text(encoding="utf-8"))
        index.pop("source_sha256")
        index["source_file"] = "oldbook.epub"
        index_path.write_text(json.dumps(index), encoding="utf-8")
        original = {p.name: p.read_bytes() for p in out.rglob("*") if p.is_file()}

        def submit():
            return self.server._job_worker(str(source), str(self.library))

        self.assertEqual(submit()["status"], "skipped")
        make_epub(source, "oldbook", "second revision")
        self.assertEqual(submit()["status"], "done")
        self.assertEqual(submit()["status"], "skipped")
        make_epub(source, "oldbook", "first revision", image=b"other")
        self.assertEqual(submit()["status"], "done")
        self.assertEqual(len(list(self.library.glob("*_data"))), 3)
        self.assertEqual({p.name: p.read_bytes() for p in out.rglob("*") if p.is_file()}, original)

    def test_cli_digest_skips_duplicate_without_parsing(self):
        source = self.root / "book.epub"
        out = self.library / "book_data"
        make_epub(source, "book", "chapter")
        reader3.process_epub(str(source), str(out))
        index = json.loads((out / "index.json").read_text(encoding="utf-8"))
        self.assertEqual(index["source_sha256"], hashlib.sha256(source.read_bytes()).hexdigest())
        with patch.object(self.server, "process_epub") as parse:
            result = self.server._job_worker(str(source), str(self.library))
        parse.assert_not_called()
        self.assertEqual(result["status"], "skipped")

    def test_matching_digest_does_not_hide_broken_book_or_missing_images(self):
        for kind in ("json", "chapters", "blank", "image", "empty_image", "count", "title"):
            with self.subTest(kind=kind):
                source = self.root / (kind + ".epub")
                out = self.library / (kind + "_data")
                make_epub(source, kind, "full content")
                reader3.process_epub(str(source), str(out))
                path = out / "book.json"
                if kind == "json":
                    path.write_text("{", encoding="utf-8")
                elif kind in ("chapters", "blank"):
                    data = json.loads(path.read_text(encoding="utf-8"))
                    if kind == "chapters":
                        data["spine"] = []
                    else:
                        data["spine"][0].update(content="", text="")
                    self.server.write_json_atomic(path, data)
                elif kind in ("count", "title"):
                    index = json.loads((out / "index.json").read_text(encoding="utf-8"))
                    if kind == "count":
                        index["chapters"] += 1
                    else:
                        index["title"] = "wrong"
                    self.server.write_json_atomic(out / "index.json", index)
                elif kind == "empty_image":
                    next((out / "images").iterdir()).write_bytes(b"")
                else:
                    next((out / "images").iterdir()).unlink()
                broken = path.read_bytes()
                result = self.server._job_worker(str(source), str(self.library))
                self.assertEqual(result["status"], "done", result)
                self.assertNotEqual(result["out_dir"], str(out))
                self.assertEqual(path.read_bytes(), broken)
                restored = Path(result["out_dir"])
                self.assertEqual(next((restored / "images").iterdir()).read_bytes(), b"image")
                self.assertIn("full content", (restored / "book.json").read_text(encoding="utf-8"))
                again = self.server._job_worker(str(source), str(self.library))
                self.assertEqual(again["status"], "skipped")
                self.assertEqual(again["out_dir"], str(restored))

    def test_image_only_book_keeps_fast_path_and_empty_source_resource_is_not_duplicated(self):
        for name, image in (("album", b"image"), ("empty", b"")):
            source = self.root / (name + ".epub")
            make_epub(source, name, "", image=image)
            result = self.server._job_worker(str(source), str(self.library))
            self.assertEqual(result["status"], "done", result)
            with patch.object(self.server, "process_epub", wraps=reader3.process_epub) as parse:
                again = self.server._job_worker(str(source), str(self.library))
            if image:
                parse.assert_not_called()
            self.assertEqual(again["status"], "skipped", again)
            self.assertEqual(again["out_dir"], result["out_dir"])

    def test_txt_cover_can_vary_but_must_not_be_missing_or_empty(self):
        source = self.root / "sample.txt"
        source.write_text("sample", encoding="utf-8")
        converted = source.with_suffix(".converted.epub")
        make_epub(converted, "sample", "sample", image=b"old", image_name="cover_image.jpg",
                  identifier="3f3f61ab-d5eb-4528-a17d-69b0778d1aa4")
        folder = self.library / "sample.converted_data"
        old = reader3.process_epub(str(converted), str(folder))
        cover = folder / "images" / "cover_image.jpg"

        def convert(args, check):
            make_epub(args[2], "sample", "sample", image=b"new", image_name="cover_image.jpg",
                      identifier="0703de58-88a3-4ddd-b5c0-93d424fc4e71")

        with patch.object(self.server, "_find_ebook_convert", return_value="converter"), \
                patch.object(self.server.subprocess, "run", side_effect=convert):
            self.assertEqual(self.server._job_worker(str(source), str(self.library))["status"], "skipped")
            cover.unlink()
            restored = self.server._job_worker(str(source), str(self.library))
            self.assertEqual(restored["status"], "done", restored)
            repaired = Path(restored["out_dir"])
            self.assertEqual((repaired / "images" / cover.name).read_bytes(), b"new")
            self.assertFalse(cover.exists())
            cover.write_bytes(b"")
            book = reader3.Book.from_dict(json.loads((repaired / "book.json").read_text(encoding="utf-8")))
            self.assertFalse(self.server._same_imported_book(folder, repaired, book, source))
            cover.write_bytes(b"old")
            self.assertTrue(self.server._same_imported_book(repaired, folder, old, converted))

    def test_source_replaced_during_processing_cannot_publish_a_wrong_digest(self):
        source = self.root / "sample.epub"
        make_epub(source, "First", "old")

        def replace_input(*args, **kwargs):
            make_epub(source, "Second", "updated text")
            return reader3.process_epub(*args, **kwargs)

        with patch.object(self.server, "process_epub", side_effect=replace_input):
            result = self.server._job_worker(str(source), str(self.library))
        self.assertEqual(result["status"], "error")
        self.assertEqual(list(self.library.glob("*_data")), [])
        retry = self.server._job_worker(str(source), str(self.library))
        self.assertEqual(retry["status"], "done")
        index = json.loads((Path(retry["out_dir"]) / "index.json").read_text(encoding="utf-8"))
        self.assertEqual(index["source_sha256"], hashlib.sha256(source.read_bytes()).hexdigest())

    def test_unregistered_upload_survives_deletion_or_replacement_and_can_be_retried(self):
        for replacement in (False, True):
            with self.subTest(replacement=replacement):
                title = "source" + str(replacement)
                source = self.root / (title + ".epub")
                make_epub(source, title, "original")
                old = source.read_bytes()
                result = self.server._job_worker(str(source), str(self.library))
                folder = Path(result["out_dir"])
                folder.rename(self.root / (title + "_backup"))
                if replacement:
                    different = self.root / "other.epub"
                    make_epub(different, "Other", "replacement")
                    reader3.process_epub(str(different), str(folder))
                future = Future()
                future.set_result(result)
                self.server.IMPORT_JOBS[title] = {
                    "status": "queued", "future": future, "temp_input": True, "file": str(source),
                }
                self.server._make_import_callback(title)(future)
                self.assertEqual(self.server.IMPORT_JOBS[title]["status"], "error")
                self.assertEqual(source.read_bytes(), old)
                self.assertEqual(self.server.load_books_index(), [])
                self.assertNotIn("_publication", self.server.IMPORT_JOBS[title])

    def test_reupload_repairs_only_changed_legacy_output_without_overwriting(self):
        source = self.root / "book.epub"
        out = self.library / "book_data"
        make_epub(source, "book", "full text")
        reader3.process_epub(str(source), str(out))
        index = json.loads((out / "index.json").read_text(encoding="utf-8"))
        index.pop("parser_revision")
        self.server.write_json_atomic(out / "index.json", index)

        def upload():
            return self.server._job_worker(str(source), str(self.library))

        self.assertEqual(upload()["status"], "skipped")
        data = json.loads((out / "book.json").read_text(encoding="utf-8"))
        data["spine"][0].update(text="", content="")
        self.server.write_json_atomic(out / "book.json", data)
        result = upload()
        self.assertEqual(result["status"], "done")
        self.assertNotEqual(Path(result["out_dir"]), out)
        new = json.loads((Path(result["out_dir"]) / "book.json").read_text(encoding="utf-8"))
        self.assertEqual(new["spine"][0]["text"], "full text")
        self.assertEqual(json.loads((out / "book.json").read_text(encoding="utf-8")), data)
        self.assertEqual(upload()["status"], "skipped")

    def test_import_recognizes_shortened_and_alternate_cli_conversion_names(self):
        for stem in ("abc", "X" * 243):
            names = self.server._import_source_names(stem + ".txt")
            for candidate in (stem, stem + ".txt"):
                self.assertIn(self.server.fit_import_stem(candidate).lower() + ".converted.epub", names)

    def test_conversion_matches_cli_output_and_records_original_source(self):
        source = self.root / "sample.txt"
        converted = source.with_suffix(".converted.epub")
        source.write_text("sample", encoding="utf-8")
        make_epub(converted, "sample", "sample", identifier="3f3f61ab-d5eb-4528-a17d-69b0778d1aa4")
        reader3.process_epub(str(converted), str(self.library / "sample.converted_data"))

        def convert(args, check):
            make_epub(args[2], "sample", source.read_text(encoding="utf-8"),
                      identifier="0703de58-88a3-4ddd-b5c0-93d424fc4e71")

        with patch.object(self.server, "_find_ebook_convert", return_value="converter"), \
                patch.object(self.server.subprocess, "run", side_effect=convert):
            self.assertEqual(self.server._job_worker(str(source), str(self.library))["status"], "skipped")
            source.write_text("changed", encoding="utf-8")
            result = self.server._job_worker(str(source), str(self.library))
        self.assertEqual(result["status"], "done")
        out = Path(result["out_dir"])
        for name in ("book.json", "index.json"):
            data = json.loads((out / name).read_text(encoding="utf-8"))
            self.assertEqual(data["source_file"], source.name)
        self.assertEqual(data["source_sha256"], hashlib.sha256(source.read_bytes()).hexdigest())

    def test_concurrent_equal_names_preserve_distinct_books(self):
        first = self.root / "A" / "book.epub"
        second = self.root / "B" / first.name
        for path, body in ((first, "first edition"), (second, "revised edition")):
            path.parent.mkdir()
            make_epub(path, "BOOK", body)
        with ThreadPoolExecutor(max_workers=3) as executor:
            jobs = [executor.submit(self.server._job_worker, str(p), str(self.library))
                    for p in (first, first, second)]
        results = [job.result() for job in jobs]
        self.assertCountEqual([r["status"] for r in results], ["done", "done", "skipped"])
        books = [json.loads(path.read_text(encoding="utf-8"))
                 for path in self.library.glob("*_data/book.json")]
        self.assertCountEqual([b["spine"][0]["text"] for b in books],
                              ["first edition", "revised edition"])

    def test_long_titles_keep_full_metadata_and_create_distinct_reusable_folders(self):
        books = []
        for ending in ("上", "下"):
            title = "超长书名" * 100 + ending
            source = self.root / (ending + ".epub")
            make_epub(source, title, ending)
            result = self.server._job_worker(str(source), str(self.library))
            self.assertEqual(result["status"], "done", str(result.get("error", ""))[:80])
            self.assertEqual(result["title"], title)
            self.assertTrue(result["book_id"].endswith("_data"))
            books.append(result["book_id"])
            again = self.server._job_worker(str(source), str(self.library))
            self.assertEqual(again["status"], "skipped")
            self.assertEqual(again["book_id"], result["book_id"])
        self.assertNotEqual(*books)

    def test_concurrent_duplicates_with_different_sanitizing_share_one_publication(self):
        first = self.root / "taken.epub"
        source = self.root / "my-book.epub"
        make_epub(first, "Same Book", "already present")
        make_epub(source, "Same Book", "another edition")
        def submit(path, flag=False):
            return self.server._job_worker(str(path), str(self.library), flag)
        self.assertEqual(submit(first)["status"], "done")
        gate = Barrier(2)
        def parse(*args, **kwargs):
            parsed = reader3.process_epub(*args, **kwargs)
            gate.wait(10)
            return parsed
        with patch.object(self.server, "process_epub", side_effect=parse), ThreadPoolExecutor(2) as pool:
            futures = [pool.submit(submit, source, flag) for flag in (True, False)]
            results = [f.result(timeout=25) for f in futures]
        self.assertCountEqual([r["status"] for r in results], ["done", "skipped"])
        self.assertEqual(results[0]["out_dir"], results[1]["out_dir"])
        self.assertEqual(len(list(self.library.glob("*_data"))), 2)

    def test_original_then_converted_epub_compares_contents_before_publishing(self):
        def convert(args, check):
            make_epub(args[2], "sample", "first", identifier="0703de58-88a3-4ddd-b5c0-93d424fc4e71")

        for stem in ("sample", "X" * 241):
            with self.subTest(length=len(stem)):
                source = self.root / (stem + ".txt")
                source.write_text("first", encoding="utf-8")
                with patch.object(self.server, "_find_ebook_convert", return_value="converter"), \
                        patch.object(self.server.subprocess, "run", side_effect=convert):
                    result = self.server._job_worker(str(source), str(self.library))
                self.assertEqual(result["status"], "done")
                converted = [self.root / (self.server.fit_import_stem(original) + ".converted.epub")
                             for original in (source.stem, source.name)]
                for path in converted:
                    make_epub(path, "sample", "first", identifier="3f3f61ab-d5eb-4528-a17d-69b0778d1aa4")
                    duplicate = self.server._job_worker(str(path), str(self.library))
                    self.assertEqual(duplicate["status"], "skipped")
                    self.assertEqual(duplicate["out_dir"], result["out_dir"])
                make_epub(converted[0], "sample", "second", identifier="3f3f61ab-d5eb-4528-a17d-69b0778d1aa4")
                self.assertEqual(self.server._job_worker(str(converted[0]), str(self.library))["status"], "done")

    def test_failed_conversion_output_cannot_be_reused_on_retry(self):
        source = self.root / "sample.txt"
        source.write_text("new", encoding="utf-8")
        attempts = []
        def convert(args, check):
            attempts.append(Path(args[2]))
            if len(attempts) == 1:
                make_epub(args[2], "failed attempt", "incomplete")
                raise self.server.subprocess.CalledProcessError(1, args)
            # 第二次转换异常退出但未写文件，不能登记第一次留下的不完整结果。

        with patch.object(self.server, "_find_ebook_convert", return_value="converter"), \
                patch.object(self.server.subprocess, "run", side_effect=convert), \
                patch.object(self.server.time, "sleep"):
            result = self.server._job_worker(str(source), str(self.library))
        self.assertEqual(len(attempts), 2)
        self.assertEqual(result["status"], "error")
        self.assertFalse(list(self.library.glob("*_data")))

    def test_import_leaves_unrelated_output_directory_intact(self):
        source = self.root / "book.epub"
        make_epub(source, "book", "chapter")
        out = self.library / "book_data"
        out.mkdir()
        notes = out / "notes.txt"
        notes.write_text("keep", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "输出位置"):
            reader3.process_epub(str(source), str(out))
        self.assertEqual(list(out.iterdir()), [notes])
        self.assertEqual(notes.read_text(encoding="utf-8"), "keep")

    def test_fallback_toc_follows_reading_order(self):
        book = epub.EpubBook()
        for uid in ("second", "unlisted", "first"):
            book.add_item(epub.EpubHtml(uid=uid, file_name=uid + ".xhtml"))
        book.spine = [("first", "yes"), ("second", "yes")]
        self.assertEqual([entry.href for entry in reader3.get_fallback_toc(book)],
                         ["first.xhtml", "second.xhtml"])

    def test_reimport_refreshes_page_and_serves_encoded_book_links(self):
        source = self.library / "C# 教程.epub"
        client = TestClient(self.server.app)
        reader_url = "/read/C%23%20%E6%95%99%E7%A8%8B_data"
        for body in ("first revision", "second revision"):
            make_epub(source, "C# 教程", body)
            response = client.post("/api/import/book", json={"path": str(source)})
            self.assertEqual(response.status_code, 200, response.text)
            page = client.get(reader_url)
            self.assertEqual(page.status_code, 200)
            self.assertIn(body, page.text)
            img = BeautifulSoup(page.text, "html.parser").find("img", src=lambda s: s and "/images/" in s)
            self.assertEqual(client.get(img["src"]).content, b"image")
        missing_dir = {"dir": str(self.root / "missing")}
        self.assertEqual(client.get(reader_url + "/0", params=missing_dir).status_code, 404)
        image_url = img["src"].split("?", 1)[0]
        self.assertEqual(client.get(image_url, params=missing_dir).status_code, 404)
        self.assertEqual(client.get("/").status_code, 200)

    def test_sync_import_cannot_overwrite_foreign_or_unknown_source(self):
        client = TestClient(self.server.app)
        self.addCleanup(client.close)
        for kind in ("other", "unknown"):
            with self.subTest(kind=kind):
                source = self.library / (kind + ".epub")
                previous = self.root / "elsewhere.epub"
                out = self.library / (kind + "_data")
                make_epub(previous, kind, "original")
                reader3.process_epub(str(previous), str(out))
                if kind == "unknown":
                    for name in ("index.json", "book.json"):
                        path = out / name
                        data = json.loads(path.read_text(encoding="utf-8"))
                        data.pop("source_file")
                        self.server.write_json_atomic(path, data)
                original = (out / "book.json").read_bytes()
                make_epub(source, kind, "incoming")
                resp = client.post("/api/import/book", json={"path": str(source)})
                self.assertEqual(resp.status_code, 409, resp.text)
                self.assertEqual((out / "book.json").read_bytes(), original)

    def test_sync_and_cli_compare_source_paths_even_for_identical_file_names(self):
        client = TestClient(self.server.app)
        self.addCleanup(client.close)
        source = self.library / "sample.epub"
        previous = self.root / "sample.epub"
        out = self.library / "sample_data"
        make_epub(previous, "First", "original")
        reader3.process_epub(str(previous), str(out), cli_source=str(previous))
        original = (out / "book.json").read_bytes()
        make_epub(source, "Second", "incoming")
        response = client.post("/api/import/book", json={"path": str(source)})
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual((out / "book.json").read_bytes(), original)

        other = self.library / "other.epub"
        make_epub(other, "Web", "original")
        response = client.post("/api/import/book", json={"path": str(other)})
        self.assertEqual(response.status_code, 200, response.text)
        new = self.root / other.name
        make_epub(new, "Foreign", "incoming")
        with self.assertRaises(ValueError):
            reader3.process_epub(str(new), str(self.library / "other_data"), cli_source=str(new))

    def test_upload_keeps_original_name_and_cleans_only_owned_inputs(self):
        server = self.server
        client = TestClient(server.app)
        existing = self.library / "book.epub"
        existing.write_bytes(b"library source")
        converted = self.library / "book.converted.epub"
        converted.write_bytes(b"existing conversion")
        staged = []

        def schedule(path, *args, **kwargs):
            staged.append(Path(path))
            self.addCleanup(server._cleanup_temp_input, {"file": path, "temp_input": True})
            return str(len(staged))

        with patch.object(server, "_schedule_import", side_effect=schedule):
            response = client.post("/api/import/upload-books", files=[
                ("files", ("book.epub", io.BytesIO(b"upload one"))),
                ("files", ("book.epub", io.BytesIO(b"upload two"))),
                ("files", ("skip.xyz", io.BytesIO(b"unsupported"))),
            ])
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.json()["errors"]), 1)
        self.assertNotEqual(staged[0].parent, staged[1].parent)
        for i, path in enumerate(staged):
            self.assertEqual(path.name, existing.name)
            self.assertEqual(path.read_bytes(), (b"upload one", b"upload two")[i])
            server._cleanup_temp_input({"file": str(path), "temp_input": True})
            self.assertFalse(path.parent.exists())
        self.assertEqual(existing.read_bytes(), b"library source")
        self.assertEqual(converted.read_bytes(), b"existing conversion")

    def test_reader_notices_external_replacement_after_cache_hit(self):
        source = self.root / "example.epub"
        out = self.library / "example_data"
        client = TestClient(self.server.app)
        for text in ("First version", "Other version"):
            make_epub(source, "Example", text)
            reader3.process_epub(str(source), str(out))
            page = client.get("/read/example_data/0")
            self.assertEqual(page.status_code, 200)
            self.assertIn(text, page.text)
