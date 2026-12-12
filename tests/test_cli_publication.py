import io
import json
import os
import subprocess
import unittest
import zipfile
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import reader3
import start
from tests.test_import_books import make_epub


class CliPublicationTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "sample.epub"
        make_epub(self.source, "First", "first edition")
        library = patch.object(start, "SCRIPT_DIR", self.root)
        library.start()
        self.addCleanup(library.stop)

    def import_then(self, before_registration):
        def publish(source, output, **kwargs):
            book = reader3.process_epub(source, output, **kwargs)
            before_registration(Path(output))
            return book

        with patch.object(start, "core_process_epub", publish), redirect_stdout(io.StringIO()):
            return start.process_epub(str(self.source))

    def test_deleted_output_is_not_reinserted(self):
        trash = self.root / "trash"
        self.assertFalse(self.import_then(lambda folder: folder.rename(trash)))
        self.assertTrue((trash / "book.json").is_file())
        self.assertEqual(start.load_books_index(), [])

    def test_replacement_is_registered_with_current_title(self):
        replacement = self.root / "replacement.epub"
        make_epub(replacement, "Second", "second edition")
        self.assertTrue(self.import_then(lambda folder: reader3.process_epub(str(replacement), str(folder))))
        self.assertEqual(start.load_books_index(), [
            {"id": "sample_data", "directory": str(self.root), "title": "Second"},
        ])

    def test_corrupt_output_index_does_not_create_shelf_entry(self):
        def corrupt(folder):
            (folder / "index.json").write_text("{", encoding="utf-8")

        self.assertFalse(self.import_then(corrupt))
        self.assertEqual(start.load_books_index(), [])

    def test_source_changed_after_parsing_leaves_existing_publication_untouched(self):
        out = self.root / "sample_data"
        reader3.process_epub(str(self.source), str(out))
        old = (out / "book.json").read_bytes()
        parse = reader3._extract_epub

        def rewrite_source(path, staging):
            book = parse(path, staging)
            make_epub(self.source, "Different", "another edition with new text")
            return book

        with patch.object(reader3, "_extract_epub", side_effect=rewrite_source):
            with self.assertRaisesRegex(ValueError, "原文件发生变化"):
                reader3.process_epub(str(self.source), str(out))
        self.assertEqual((out / "book.json").read_bytes(), old)

    def test_cli_does_not_replace_foreign_or_unidentified_books(self):
        other = self.root / "other.epub"
        make_epub(other, "sample", "another book")
        out = self.root / "sample_data"
        reader3.process_epub(str(other), str(out))
        for unknown in (False, True):
            with self.subTest(unknown=unknown), redirect_stdout(io.StringIO()):
                if unknown:
                    for name in ("index.json", "book.json"):
                        path = out / name
                        data = json.loads(path.read_text(encoding="utf-8"))
                        data.pop("source_file")
                        path.write_text(json.dumps(data), encoding="utf-8")
                before = (out / "book.json").read_bytes()
                self.assertFalse(start.process_epub(str(self.source)))
                self.assertEqual((out / "book.json").read_bytes(), before)
                self.assertEqual(start.load_books_index(), [])

    def test_same_named_epub_in_another_directory_cannot_revise_the_first(self):
        other = self.root / "elsewhere" / self.source.name
        other.parent.mkdir()
        make_epub(other, "Other", "other book")
        with redirect_stdout(io.StringIO()):
            self.assertTrue(start.process_epub(str(self.source)))
            self.assertFalse(start.process_epub(str(other)))
            make_epub(self.source, "Revised", "second edition")
            self.assertTrue(start.process_epub(str(self.source)))
        self.assertEqual([entry["title"] for entry in start.load_books_index()], ["Revised"])

    def test_reimport_does_not_append_suffix_to_long_directory_name(self):
        folder = self.root / ("a" * 212 + "_data")
        rename = os.rename

        def bounded_rename(src, dst):
            if len(Path(dst).name) > 255:
                raise OSError("filename too long")
            return rename(src, dst)

        with patch.object(reader3.os, "rename", side_effect=bounded_rename), redirect_stdout(io.StringIO()):
            reader3.process_epub(str(self.source), str(folder))
            make_epub(self.source, "Revised", "second edition")
            reader3.process_epub(str(self.source), str(folder))
        self.assertIn("second edition", (folder / "book.json").read_text(encoding="utf-8"))

    @staticmethod
    def fake_convert(cmd, **kwargs):
        text = Path(cmd[1]).read_text(encoding="utf-8")
        make_epub(Path(cmd[-1]), text, text)
        return subprocess.CompletedProcess(cmd, 0)

    def test_long_source_converts_without_overlong_artifact_or_backup(self):
        source = self.root / ("a" * 241 + ".txt")
        source.write_text("original", encoding="utf-8")
        with patch.object(start.subprocess, "run", side_effect=self.fake_convert), redirect_stdout(io.StringIO()):
            self.assertTrue(start.process_book_file(str(source)))
            source.write_text("revised", encoding="utf-8")
            self.assertTrue(start.process_book_file(str(source)))
        self.assertEqual(len(list(self.root.glob("*.converted.epub"))), 1)
        self.assertEqual([entry["title"] for entry in start.load_books_index()], ["revised"])

    def test_conversion_keeps_unidentified_or_user_edited_artifact(self):
        src = self.root / "sample.txt"
        src.write_text("new book", encoding="utf-8")
        converted = self.root / "sample.converted.epub"
        make_epub(converted, "Existing", "must survive")
        old = converted.read_bytes()
        with patch.object(start.subprocess, "run", side_effect=self.fake_convert), redirect_stdout(io.StringIO()):
            self.assertTrue(start.process_book_file(str(src)))
            self.assertEqual(converted.read_bytes(), old)
            revised = self.root / "sample.txt.converted.epub"
            make_epub(revised, "Changed", "manual changes")
            changed = revised.read_bytes()
            self.assertFalse(start.process_book_file(str(src)))
            self.assertEqual(revised.read_bytes(), changed)

    def test_conversions_with_equal_stems_remain_separate_and_reusable(self):
        with patch.object(start.subprocess, "run", side_effect=self.fake_convert), redirect_stdout(io.StringIO()):
            for name, text in (("sample.txt", "first"), ("sample.pdf", "other"), ("sample.txt", "revised")):
                src = self.root / name
                src.write_text(text, encoding="utf-8")
                self.assertTrue(start.process_book_file(str(src)))
        self.assertCountEqual([entry["title"] for entry in start.load_books_index()], ["revised", "other"])
        self.assertEqual(len(list(self.root.glob("*.converted.epub"))), 2)

    def test_unchanged_converted_file_can_be_read_directly_without_losing_ownership(self):
        src = self.root / "sample.txt"
        converted = self.root / "sample.converted.epub"
        src.write_text("first", encoding="utf-8")
        with patch.object(start.subprocess, "run", side_effect=self.fake_convert), redirect_stdout(io.StringIO()):
            self.assertTrue(start.process_book_file(str(src)))
            self.assertTrue(start.process_book_file(str(converted)))
            other = self.root / "elsewhere" / converted.name
            other.parent.mkdir()
            other.write_bytes(converted.read_bytes())
            self.assertFalse(start.process_book_file(str(other)))
            src.write_text("revised", encoding="utf-8")
            self.assertTrue(start.process_book_file(str(src)))
            self.assertEqual([entry["title"] for entry in start.load_books_index()], ["revised"])
            make_epub(converted, "Different", "manual changes")
            self.assertFalse(start.process_book_file(str(converted)))
            self.assertEqual([entry["title"] for entry in start.load_books_index()], ["revised"])

    def test_conversion_and_publication_rollback_together(self):
        src = self.root / "sample.txt"
        converted = self.root / "sample.converted.epub"
        book = self.root / "sample.converted_data" / "book.json"
        src.write_text("first edition", encoding="utf-8")
        with patch.object(start.subprocess, "run", side_effect=self.fake_convert), redirect_stdout(io.StringIO()):
            self.assertTrue(start.process_book_file(str(src)))
            old = (converted.read_bytes(), book.read_bytes())
            src.write_text("revised", encoding="utf-8")
            for failure in ("book", "epub"):
                with self.subTest(failure=failure):
                    operation = "rename" if failure == "book" else "replace"
                    original = getattr(os, operation)
                    target = book.parent if failure == "book" else converted

                    def fail_publish(src_path, dst_path):
                        if Path(dst_path) == target and Path(src_path).name in ("book", "book.epub"):
                            raise PermissionError("file in use")
                        return original(src_path, dst_path)

                    with patch.object(os, operation, side_effect=fail_publish):
                        self.assertFalse(start.process_book_file(str(src)))
                    self.assertEqual((converted.read_bytes(), book.read_bytes()), old)
                    self.assertEqual(list(self.root.glob(".reader3-old-*")), [])
            self.assertTrue(start.process_book_file(str(src)))
            self.assertEqual([entry["title"] for entry in start.load_books_index()], ["revised"])

    def test_legacy_matching_conversion_can_be_updated_but_not_with_unreadable_epub(self):
        src = self.root / "sample.txt"
        src.write_text("revised", encoding="utf-8")
        converted = self.root / "sample.converted.epub"
        make_epub(converted, "first", "old")
        out = self.root / "sample.converted_data"
        reader3.process_epub(str(converted), str(out))
        old = converted.read_bytes()

        def invalid(cmd, **kwargs):
            with zipfile.ZipFile(cmd[-1], "w") as archive:
                archive.writestr("META-INF/container.xml", '<container><rootfiles>'
                                 '<rootfile full-path="missing.opf" media-type="application/oebps-package+xml"/>'
                                 '</rootfiles></container>')
            return subprocess.CompletedProcess(cmd, 0)

        with patch.object(start.subprocess, "run", side_effect=invalid), redirect_stdout(io.StringIO()):
            self.assertEqual(start.convert_to_epub(str(src)), "")
        self.assertEqual(converted.read_bytes(), old)
        with patch.object(start.subprocess, "run", side_effect=self.fake_convert), redirect_stdout(io.StringIO()):
            self.assertTrue(start.process_book_file(str(src)))
        self.assertNotEqual(converted.read_bytes(), old)
        self.assertIn("revised", (out / "book.json").read_text(encoding="utf-8"))

    def test_calibre_failure_or_missing_output_never_reuses_or_truncates_an_older_epub(self):
        text = self.root / "sample.txt"
        converted = self.root / "sample.converted.epub"
        for mode in ("failure", "missing", "invalid", "changed"):
            with self.subTest(mode=mode):
                text.write_text("first", encoding="utf-8")
                converted.write_bytes(self.source.read_bytes())
                previous = converted.read_bytes()

                def convert(cmd, **kwargs):
                    if mode in ("failure", "invalid"):
                        Path(cmd[-1]).write_bytes(b"not an epub")
                    if mode == "changed":
                        make_epub(Path(cmd[-1]), "Changed", "new")
                        text.write_text("changed during import", encoding="utf-8")
                    return subprocess.CompletedProcess(cmd, int(mode == "failure"))

                with patch.object(start.subprocess, "run", side_effect=convert):
                    self.assertEqual(start.convert_to_epub(str(text)), "")
                self.assertEqual(converted.read_bytes(), previous)
                self.assertEqual(list(self.root.glob(".reader3-convert-*")), [])
