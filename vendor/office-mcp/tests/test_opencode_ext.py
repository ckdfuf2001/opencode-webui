"""Fork tests: msg path helpers, embedded OOXML roundtrip, compat read/edit."""

from __future__ import annotations

import io
import os
import struct
import sys
import zipfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from opencode_ext import embedded as emb
from opencode_ext import msg as msgmod
from opencode_ext import compat


def make_ole10native(filename: str, payload: bytes) -> bytes:
    filepath = f"C:\\temp\\{filename}".encode() + b"\x00"
    head = struct.pack("<I", 0) + b"\x00\x00" + filename.encode() + b"\x00" + filepath
    head += struct.pack("<I", 0) + struct.pack("<I", len(payload))
    total = struct.pack("<I", len(head) + len(payload) - 4)
    return total + head[4:] + payload


def make_xlsx_with_embedding(path: str, inner_name: str, inner_data: bytes) -> None:
    from openpyxl import Workbook

    wb = Workbook()
    wb.active["A1"] = "hello embedded test"
    wb.save(path)
    # inject embeddings/*.bin as Ole10Native-carrying OLE? For headless test we
    # store the raw native block; list_embedded must still surface it.
    native = make_ole10native(inner_name, inner_data)
    with zipfile.ZipFile(path, "a") as zf:
        zf.writestr("xl/embeddings/oleObject1.bin", native)


def test_parse_ole10native_roundtrip() -> None:
    payload = "embedded-doc-bytes".encode()
    name, out = emb.parse_ole10native(make_ole10native("note.txt", payload))
    assert name == "note.txt"
    assert out == payload


def test_embedded_list_and_extract_xlsx(tmp_path) -> None:
    xlsx = str(tmp_path / "sample.xlsx")
    make_xlsx_with_embedding(xlsx, "inner.txt", "inner-bytes".encode())
    entries = emb.list_embedded(xlsx)
    assert len(entries) == 1
    assert entries[0]["container"] == "ooxml"
    out = emb.extract_embedded(xlsx, 0, str(tmp_path / "out"))
    assert os.path.isfile(out)
    assert open(out, "rb").read() == "inner-bytes".encode()


def test_embedded_empty_for_plain_xlsx(tmp_path) -> None:
    from openpyxl import Workbook

    xlsx = str(tmp_path / "plain.xlsx")
    wb = Workbook()
    wb.active["A1"] = "plain"
    wb.save(xlsx)
    assert emb.list_embedded(xlsx) == []


def test_compat_read_write_docx_xlsx_pptx(tmp_path) -> None:
    import docx
    from openpyxl import Workbook
    from pptx import Presentation

    d = str(tmp_path / "a.docx")
    doc = docx.Document()
    doc.add_paragraph("hello docx world")
    doc.save(d)
    assert "hello docx world" in compat.read_document_local(d)

    x = str(tmp_path / "b.xlsx")
    wb = Workbook()
    wb.active["A1"] = "hello xlsx world"
    wb.save(x)
    assert "hello xlsx world" in compat.read_document_local(x)

    p = str(tmp_path / "c.pptx")
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    slide.shapes.add_textbox(0, 0, 100000, 100000).text_frame.text = "hello pptx world"
    prs.save(p)
    assert "hello pptx world" in compat.read_document_local(p)

    res = compat.edit_document_local(d, [{"op": "replace", "find": "world", "replace": "fork"}])
    assert res[0]["applied"] is True
    assert "hello docx fork" in compat.read_document_local(d)


def test_msg_path_helpers(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("OPCODE_WEBUI_REPOS", str(tmp_path))
    resolved = msgmod.resolve_path("myrepo/a.msg").replace("\\", "/")
    assert resolved.endswith("myrepo/a.msg")
    d = msgmod.default_attachment_dir("/tmp/mail/report.msg")
    assert d.endswith("report_msg")
    assert msgmod._human_size(2048) == "2.0 KB"


def test_resolve_path_single_prefix(tmp_path, monkeypatch) -> None:
    # 단일 prefix는 그대로 해석된다 (치유 없음 — 잘못된 입력은 File not found)
    real = tmp_path / "doc-reader" / "chat_uploads"
    real.mkdir(parents=True)
    (real / "image.png").write_bytes(b"fake")
    monkeypatch.setenv("OPCODE_WEBUI_REPOS", str(tmp_path))
    single = msgmod.resolve_path("doc-reader/chat_uploads/image.png").replace("\\", "/")
    assert single.endswith("doc-reader/chat_uploads/image.png")


def _make_ws(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    repos = ws / "repos" / "aaa"
    repos.mkdir(parents=True)
    (repos / "spec.docx").write_bytes(b"fake")
    monkeypatch.setenv("OPCODE_WEBUI_WORKSPACE", str(ws))
    monkeypatch.setenv("OPCODE_WEBUI_REPOS", str(ws / "repos"))
    return ws


def test_repair_absolute_workspace_path_missing_repos(tmp_path, monkeypatch) -> None:
    # <ws>/aaa/spec.docx (repos 빠짐) -> <ws>/repos/aaa/spec.docx
    ws = _make_ws(tmp_path, monkeypatch)
    broken = os.path.join(str(ws), "aaa", "spec.docx")
    fixed = msgmod.repair_absolute_workspace_path(broken)
    assert fixed.replace("\\", "/").endswith("workspace/repos/aaa/spec.docx")
    assert msgmod.resolve_path(broken).replace("\\", "/").endswith("workspace/repos/aaa/spec.docx")


def test_repair_absolute_workspace_path_keeps_good_paths(tmp_path, monkeypatch) -> None:
    ws = _make_ws(tmp_path, monkeypatch)
    good = os.path.join(str(ws), "repos", "aaa", "spec.docx")
    assert msgmod.repair_absolute_workspace_path(good) == good
    # workspace 루트 실파일이 있으면 원본 유지
    root_file = ws / "notes.txt"
    root_file.write_text("hi")
    assert msgmod.repair_absolute_workspace_path(str(root_file)) == str(root_file)
    # 첫 세그먼트가 레포가 아니면 손대지 않음
    other = os.path.join(str(ws), "cache", "tts", "x.mp3")
    assert msgmod.repair_absolute_workspace_path(other) == other
    # workspace 밖 절대경로는 그대로
    foreign = str(tmp_path / "elsewhere" / "f.docx")
    assert msgmod.repair_absolute_workspace_path(foreign) == foreign
    # 상대경로·빈값은 그대로
    assert msgmod.repair_absolute_workspace_path("aaa/spec.docx") == "aaa/spec.docx"


def test_repair_absolute_workspace_path_new_file(tmp_path, monkeypatch) -> None:
    # 둘 다 없으면(신규 생성) 레포 휴리스틱상 보정본을 돌려준다
    ws = _make_ws(tmp_path, monkeypatch)
    broken = os.path.join(str(ws), "aaa", "new.pptx")
    assert not os.path.exists(broken)
    fixed = msgmod.repair_absolute_workspace_path(broken)
    assert fixed.replace("\\", "/").endswith("workspace/repos/aaa/new.pptx")


def test_embedded_replace_uses_lock_and_put(tmp_path, monkeypatch) -> None:
    import server as srv

    xlsx = str(tmp_path / "outer.xlsx")
    make_xlsx_with_embedding(xlsx, "inner.txt", b"old-bytes")
    repl = tmp_path / "new_inner.txt"
    repl.write_bytes(b"new-bytes")

    calls: list[tuple[str, str]] = []

    def fake_http_json(method, url, payload=None):
        calls.append((method, url))
        if method == "GET":
            return {"hash": "H", "partHash": "P", "size": 1}
        if method == "POST":
            assert payload["part"] == "xl/embeddings/oleObject1.bin"
            assert payload["token"]
            return {"lockId": "L1", "expiresAt": 999, "renewed": False}
        return {"ok": True}

    def fake_put(url, fields, filename, payload):
        calls.append(("PUT", url))
        assert payload == b"new-bytes"
        assert fields["lockId"] == "L1"
        assert fields["baseHash"] == "H"
        assert fields["partHash"] == "P"
        return {"ok": True, "newHash": "NH"}

    monkeypatch.setattr(srv, "_http_json", fake_http_json)
    monkeypatch.setattr(srv, "_put_multipart", fake_put)
    monkeypatch.setenv("OPCODE_WEBUI_BACKEND", "http://test-webui")

    res = srv.embedded_replace(xlsx, str(repl), index=0)
    assert res["ok"] is True
    assert res["result"]["newHash"] == "NH"
    assert [m for m, _ in calls] == ["GET", "POST", "PUT", "DELETE"]
