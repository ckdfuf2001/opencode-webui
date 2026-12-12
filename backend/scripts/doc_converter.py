import base64
import hashlib
import json
import os
import re
import sys
import tempfile
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote, urlparse

try:
    from office_ops import configure_ppt_render as _configure_ppt_render
    from office_ops import list_ops as _office_list_ops
    from office_ops import run_office_op as _run_office_op
except Exception:
    _configure_ppt_render = None
    _office_list_ops = None
    _run_office_op = None

CACHE_DIR = os.path.join(tempfile.gettempdir(), "opencode-doc-conv")
os.makedirs(CACHE_DIR, exist_ok=True)

# 변환 로직이 바뀌면 올린다 (구 캐시 무효화 — 예: Excel SaveAs 17은 PDF가 아니라 xlt였다).
CACHE_VERSION = 2

DOC_EXTS = {".docx", ".doc", ".docm", ".dotm"}
XLS_EXTS = {".xlsx", ".xls", ".xlsm", ".xltx", ".xltm", ".xlsb"}
PPT_EXTS = {".pptx", ".ppt", ".pptm", ".ppsx", ".potx"}
SUPPORTED_EXTS = DOC_EXTS | XLS_EXTS | PPT_EXTS
# 가벼운 OCR용 이미지 확장자 (Pillow + pytesseract, Tesseract 본체 별도 설치 필요)
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".bmp", ".tiff", ".tif", ".webp"}
OCR_EXTS = IMAGE_EXTS | {".pdf"}


def _strip_zone_identifier(source_path):
    """Remove the Mark-of-the-Web (Zone.Identifier) alternate data stream so
    Office does not open the file in Protected View (read-only)."""
    try:
        import ctypes

        ctypes.windll.kernel32.DeleteFileW(source_path + ":Zone.Identifier")
    except Exception:
        pass


_LOCK_FILE = os.path.join(CACHE_DIR, "office_pids.json")
_managed = set()

_COM_MODULES = ("win32com", "pythoncom", "psutil")
_INSTALL_HINT = "pip install -r backend/requirements.txt"


def _ensure_deps(additional=(), require_com=True):
    import importlib

    required = _COM_MODULES if require_com else ()
    for mod in tuple(required) + tuple(additional):
        try:
            importlib.import_module(mod)
        except ImportError as exc:
            raise RuntimeError(
                f"Missing Python dependency '{mod}'. "
                f"Run: {_INSTALL_HINT}"
            ) from exc


def _persist():
    try:
        with open(_LOCK_FILE, "w", encoding="utf-8") as f:
            json.dump({"managed": sorted([list(p) for p in _managed])}, f)
    except Exception:
        pass


def _reap(name, pid):
    try:
        import psutil

        proc = psutil.Process(pid)
        if proc.is_running() and (proc.name() or "").upper() == name:
            proc.kill()
            try:
                proc.wait(timeout=3)
            except psutil.TimeoutExpired:
                pass
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        pass
    except Exception:
        pass


def _reap_stale():
    """Kill any Office processes we spawned in a previous (possibly crashed) run."""
    try:
        with open(_LOCK_FILE, "r", encoding="utf-8") as f:
            items = json.load(f).get("managed", [])
    except Exception:
        return
    for name, pid in items:
        _reap(name, pid)
    _managed.clear()
    _persist()


def _app_pid(app):
    """자신이 띄운 Office 인스턴스의 PID (Hwnd 경유). 윈도우가 없으면 None."""
    try:
        hwnd = int(app.Hwnd or 0)
    except Exception:
        return None
    if not hwnd:
        return None
    try:
        import ctypes
        from ctypes import wintypes

        pid = wintypes.DWORD()
        ctypes.windll.user32.GetWindowThreadProcessId(wintypes.HWND(hwnd), ctypes.byref(pid))
        return int(pid.value) or None
    except Exception:
        return None


def _quit_app(app, pid, exe_name):
    """자신의 인스턴스만 종료한다.
    예전 스냅샷-diff 방식은 병렬 변환 중인 다른 요청의 인스턴스까지 죽여서
    동시에 연 문서를 실패시켰다."""
    try:
        app.Quit()
    except Exception:
        pass
    if not pid:
        return
    try:
        import time as _time

        _time.sleep(1.0)
    except Exception:
        pass
    try:
        import psutil

        proc = psutil.Process(pid)
        if proc.is_running() and (proc.name() or "").upper() == exe_name:
            _managed.add((exe_name, pid))
            _persist()
            _reap(exe_name, pid)
            _managed.discard((exe_name, pid))
            _persist()
    except Exception:
        pass


def cache_path(source_path):
    try:
        st = os.stat(source_path)
        key = f"{st.st_mtime_ns}:{st.st_size}:{os.path.abspath(source_path)}"
    except OSError:
        key = os.path.abspath(source_path)
    digest = hashlib.sha256(f"v{CACHE_VERSION}:{key}".encode("utf-8")).hexdigest()
    return os.path.join(CACHE_DIR, digest + ".pdf")


def _export(source_path, tmp_path):
    import win32com.client

    ext = os.path.splitext(source_path)[1].lower()
    if ext in DOC_EXTS:
        app = win32com.client.DispatchEx("Word.Application")
        try:
            app.Visible = False
            app.DisplayAlerts = False
            try:
                app.AutomationSecurity = 3
            except Exception:
                pass
            pid = _app_pid(app)
            doc = app.Documents.Open(source_path, ReadOnly=True)
            try:
                doc.SaveAs(tmp_path, FileFormat=17)
            finally:
                doc.Close(False)
        finally:
            _quit_app(app, pid, "WINWORD.EXE")
    elif ext in XLS_EXTS:
        app = win32com.client.DispatchEx("Excel.Application")
        try:
            # 조용한 자동화: 창·상태바("게시 중 %")·이벤트·링크 프롬프트 전부 억제.
            # ExportAsFixedFormat은 게시 진행 다이얼로그를 띄우므로
            # 조용한 SaveAs PDF(17)로 내보낸다 (PageSetup은 동일 적용).
            app.Visible = False
            app.ScreenUpdating = False
            app.DisplayAlerts = False
            app.EnableEvents = False
            app.AskToUpdateLinks = False
            app.DisplayStatusBar = False
            try:
                app.AutomationSecurity = 3
            except Exception:
                pass
            pid = _app_pid(app)
            wb = app.Workbooks.Open(source_path, UpdateLinks=0, ReadOnly=True)
            try:
                # FileFormat 57이 Excel의 PDF다 (17은 Word-PDF/Excel-xlt라 OLE가 나온다).
                # PageSetup은 건드리지 않는다 — 원본 인쇄 설정을 그대로 내보낸다.
                wb.SaveAs(tmp_path, FileFormat=57)
            finally:
                try:
                    wb.Close(False)
                except Exception:
                    pass
                _quit_app(app, pid, "EXCEL.EXE")
        finally:
            pass
    elif ext in PPT_EXTS:
        app = win32com.client.DispatchEx("PowerPoint.Application")
        try:
            try:
                app.AutomationSecurity = 3
            except Exception:
                pass
            pid = _app_pid(app)
            pres = app.Presentations.Open(source_path, ReadOnly=True, WithWindow=False)
            try:
                pres.SaveAs(tmp_path, 32)
            finally:
                pres.Close()
        finally:
            _quit_app(app, pid, "POWERPNT.EXE")


def convert(source_path, refresh=False):
    _strip_zone_identifier(source_path)
    ext = os.path.splitext(source_path)[1].lower()
    if ext not in SUPPORTED_EXTS:
        raise ValueError(f"Unsupported document type: {ext}")
    _ensure_deps()

    out_path = cache_path(source_path)
    if refresh:
        try:
            os.remove(out_path)
        except OSError:
            pass
    if os.path.exists(out_path):
        return out_path, True

    import pythoncom

    tmp_path = _unique_tmp_path(out_path, ".pdf")
    pythoncom.CoInitialize()
    try:
        _export(source_path, tmp_path)
    finally:
        pythoncom.CoUninitialize()

    if not os.path.exists(tmp_path):
        raise RuntimeError("Conversion produced no output")
    try:
        os.replace(tmp_path, out_path)
    finally:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
    return out_path, False


def _unique_tmp_path(final_path, suffix):
    """동시 변환이 같은 tmp를 공유하면 캐시가 깨진다 — 요청별 고유 tmp."""
    import uuid

    return f"{final_path[:-4]}.conv-{os.getpid()}-{uuid.uuid4().hex[:8]}{suffix}"


def _atomic_write_text(final_path, data):
    """텍스트 캐시 원자 기록 (동시 쓰기 깨짐 방지). 실패해도 조용히 넘긴다."""
    import uuid

    tmp_path = f"{final_path}.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            f.write(data)
        os.replace(tmp_path, final_path)
    except Exception:
        pass
    finally:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass


def _extract_pdf_text(source_path):
    try:
        from pypdf import PdfReader
    except ImportError:
        from PyPDF2 import PdfReader
    reader = PdfReader(source_path)
    pages = []
    for page in reader.pages:
        text = (page.extract_text() or "").strip()
        if text:
            pages.append(text)
    return "\n\n".join(pages)


def _frozen_roots():
    """PyInstaller onefile anchor dirs (release/scripts/*.exe → release/).

    Frozen 상태에서는 __file__ 기준 탐색이 번들 임시폴더(_MEI*)를 가리키고,
    스폰 CWD(opencode는 workspace/)도 어긋나므로 exe 위치를 기준으로 찾는다.
    """
    import sys
    if not getattr(sys, "frozen", False):
        return []
    exe_dir = os.path.dirname(os.path.abspath(sys.executable))
    return [os.path.abspath(os.path.join(exe_dir, ".."))]


def _env_roots():
    """명시 루트 (OPCODE_WEBUI_ROOT). 백엔드가 doc-converter 스폰 env로 내려준다."""
    root = (os.environ.get("OPCODE_WEBUI_ROOT") or "").strip().strip("\"'")
    if not root:
        return []
    ap = os.path.abspath(root)
    return [ap] if os.path.isdir(ap) else []


def _resolve_bundled_tesseract():
    """bin/tesseract/tesseract.exe 가 있으면 우선 사용 (pull 후 바로 동작)."""
    candidates = []
    for root in _env_roots():
        candidates.append(os.path.join(root, "bin", "tesseract", "tesseract.exe"))
    candidates.append(
        os.path.join(os.path.dirname(__file__), "..", "..", "bin", "tesseract", "tesseract.exe"),
    )
    for root in _frozen_roots():
        candidates.append(os.path.join(root, "bin", "tesseract", "tesseract.exe"))
    candidates += [
        os.path.join(os.getcwd(), "bin", "tesseract", "tesseract.exe"),
        os.path.join(os.getcwd(), "release", "bin", "tesseract", "tesseract.exe"),
        os.path.join(tempfile.gettempdir(), "tesseract-ocr", "tesseract.exe"),
    ]
    for p in candidates:
        ap = os.path.abspath(p)
        if os.path.isfile(ap):
            return ap
    return None


def _extract_image_text_with_boxes(source_path):
    """가벼운 OCR: Pillow + pytesseract 로 텍스트와 단어별 좌표 반환.
    반환: {"text": str, "boxes": [{"text":str,"left":int,"top":int,"width":int,"height":int,"conf":float}]}
    Tesseract 본체가 없으면 RuntimeError."""
    try:
        from PIL import Image
        import pytesseract
        from pytesseract import Output
    except ImportError as exc:
        raise RuntimeError(f"OCR deps missing: {exc}. pip install Pillow pytesseract") from exc
    # 번들된 tesseract 우선 사용 (bin/tesseract) — tesseract 본체가 PATH에 있어도 kor 데이터는 번들 것을 우선 쓰면 한글 된다
    bundled = _resolve_bundled_tesseract()
    bundled_tessdata = None
    if bundled:
        pytesseract.pytesseract.tesseract_cmd = bundled
        bundled_tessdata = os.path.join(os.path.dirname(bundled), "tessdata")
    else:
        # PATH tesseract라도 번들 tessdata가 있으면 한글을 위해 그걸 쓰자
        tessdata_candidates = []
        for root in _env_roots():
            tessdata_candidates.append(os.path.join(root, "bin", "tesseract", "tessdata"))
        tessdata_candidates.append(
            os.path.join(os.path.dirname(__file__), "..", "..", "bin", "tesseract", "tessdata"),
        )
        for root in _frozen_roots():
            tessdata_candidates.append(os.path.join(root, "bin", "tesseract", "tessdata"))
        tessdata_candidates.append(os.path.join(os.getcwd(), "bin", "tesseract", "tessdata"))
        for p in tessdata_candidates:
            ap = os.path.abspath(p)
            if os.path.isdir(ap) and os.path.isfile(os.path.join(ap, "kor.traineddata")):
                bundled_tessdata = ap
                break
    if bundled_tessdata and os.path.isdir(bundled_tessdata):
        # TESSDATA_PREFIX는 tessdata 디렉터리 자체를 가리켜야 한다.
        # 부모(bin/tesseract)를 가리키면 언어가 tessdata/kor 로 인식돼
        # "Failed loading language" 로 OCR 전체가 실패한다 (실측 확인).
        os.environ["TESSDATA_PREFIX"] = os.path.abspath(bundled_tessdata)
    # Tesseract 실행 가능 여부 사전 체크
    try:
        pytesseract.get_tesseract_version()
    except Exception as exc:
        hint = bundled or "PATH"
        raise RuntimeError(
            f"Tesseract OCR engine not found (tried {hint}). "
            "Run `npm run tesseract:install` or install Tesseract (https://github.com/UB-Mannheim/tesseract/wiki) "
            "and ensure `tesseract` is in PATH. Bundled path: bin/tesseract/tesseract.exe"
        ) from exc
    img = Image.open(source_path)
    # RGB로 변환 (팰트/알파 대응)
    if img.mode not in ("RGB", "L"):
        img = img.convert("RGB")
    # 저해상도 업스케일: Tesseract는 300DPI 전후에서 정확도가 나온다.
    # 긴 변 2000px 미만이면 2x LANCZOS (상한 5000px — 연산량 폭증 방지).
    # boxes는 아래에서 원본 좌표로 역보정한다.
    w0, h0 = img.size
    scale = 1.0
    if max(w0, h0) < 2000:
        scale = min(2.0, 5000.0 / max(w0, h0))
        if scale > 1.01:
            img = img.resize((int(w0 * scale + 0.5), int(h0 * scale + 0.5)), Image.LANCZOS)
        else:
            scale = 1.0
    # kor+eng+equ를 먼저 시도 (equ=수식/기호, 낱개 통합 파일은 없으므로 조합).
    # equ만 없고 kor는 있으면 다음 체인으로 폴백. kor 자체가 없으면 명확한 에러로 안내.
    last_exc = None
    lang_used = "eng"
    for lang in ("kor+eng+equ", "kor+eng", "eng"):
        try:
            cfg = "--oem 1 --psm 6" if "kor" in lang else "--oem 3 --psm 6"
            data = pytesseract.image_to_data(img, lang=lang, config=cfg, output_type=Output.DICT)
            lang_used = lang
            break
        except Exception as exc:
            last_exc = exc
            msg = str(exc).lower()
            is_load_error = "failed loading language" in msg or "traineddata" in msg
            if is_load_error and "+equ" in lang:
                # equ 부재 가능 — kor+eng 체인에서 kor 유무를 다시 판정한다
                continue
            # kor 데이터 없음 → 한글 출력 안 됨 원인이므로 명확히 안내하고 eng로 숨기지 않음
            if "kor" in msg or "traineddata" in msg or "failed loading language" in msg:
                raise RuntimeError(
                    "Korean OCR data (kor.traineddata) not found. Run `npm run tesseract:install` "
                    "or `node scripts/install-tesseract.js` to download bin/tesseract/tessdata/kor.traineddata, "
                    "or install Tesseract kor language pack. Original error: " + str(exc)
                ) from exc
            if lang == "eng":
                raise RuntimeError(f"OCR failed: {exc}") from exc
            continue
    boxes = []
    texts = []
    n = len(data.get("text", []))
    for i in range(n):
        t = (data["text"][i] or "").strip()
        if not t:
            continue
        try:
            conf = float(data["conf"][i])
        except Exception:
            conf = -1
        # conf -1은 제외, 너무 낮은 신뢰도도 제외하려면 threshold 조정 가능
        # 업스케일했으면 원본 좌표로 역보정 (호출자는 원본 기준 박스를 기대한다)
        boxes.append({
            "text": t,
            "left": int(data["left"][i] / scale),
            "top": int(data["top"][i] / scale),
            "width": int(data["width"][i] / scale),
            "height": int(data["height"][i] / scale),
            "conf": conf,
            "block_num": int(data.get("block_num", [0]*n)[i]),
            "line_num": int(data.get("line_num", [0]*n)[i]),
        })
        texts.append(t)
    full_text = " ".join(texts) if texts else pytesseract.image_to_string(img, lang=lang, config="--oem 3 --psm 6").strip()
    return {"text": full_text, "boxes": boxes}


def _describe_image(source_path):
    """OCR 없이 읽을 수 있는 이미지 기본 정보 (OCR 실패 시 폴백용).
    tesseract 미설치·데이터 없음이어도 PIL만으로 동작한다."""
    from PIL import Image

    try:
        size_bytes = os.path.getsize(source_path)
    except OSError:
        size_bytes = 0
    if size_bytes >= 1024 * 1024:
        size_str = f"{size_bytes / (1024 * 1024):.1f}MB"
    elif size_bytes >= 1024:
        size_str = f"{size_bytes / 1024:.1f}KB"
    else:
        size_str = f"{size_bytes}B"
    try:
        with Image.open(source_path) as img:
            fmt = (img.format or os.path.splitext(source_path)[1].lstrip(".").upper() or "IMAGE")
            w, h = img.size
            mode = img.mode
    except Exception:
        fmt, w, h, mode = os.path.splitext(source_path)[1].lstrip(".").upper() or "IMAGE", 0, 0, "?"
    dims = f"{w}x{h}" if w and h else "unknown size"
    return f"[image: {fmt} {dims} {mode}, {size_str}]"


def _extract_word_text(source_path):
    import win32com.client

    app = win32com.client.DispatchEx("Word.Application")
    try:
        app.Visible = False
        app.ScreenUpdating = False
        app.DisplayAlerts = False
        pid = _app_pid(app)
        doc = app.Documents.Open(source_path, ReadOnly=True)
        try:
            return doc.Content.Text
        finally:
            doc.Close(False)
    finally:
        _quit_app(app, pid, "WINWORD.EXE")


def _extract_excel_text(source_path):
    import win32com.client

    app = win32com.client.DispatchEx("Excel.Application")
    try:
        app.Visible = False
        app.ScreenUpdating = False
        app.DisplayAlerts = False
        app.EnableEvents = False
        app.AskToUpdateLinks = False
        app.DisplayStatusBar = False
        pid = _app_pid(app)
        wb = app.Workbooks.Open(source_path, UpdateLinks=0, ReadOnly=True)
        try:
            lines = []
            for ws in wb.Worksheets:
                lines.append(f"[Sheet: {ws.Name}]")
                used = ws.UsedRange
                if used is None:
                    continue
                rows = used.Rows.Count
                cols = used.Columns.Count
                for r in range(1, rows + 1):
                    values = []
                    for c in range(1, cols + 1):
                        value = None
                        try:
                            value = used.Cells(r, c).Value
                        except Exception:
                            pass
                        if value is not None:
                            values.append(str(value))
                    if any(v.strip() for v in values):
                        lines.append("\t".join(values))
            return "\n".join(lines)
        finally:
            wb.Close(False)
    finally:
        _quit_app(app, pid, "EXCEL.EXE")


def _extract_powerpoint_text(source_path):
    import win32com.client

    app = win32com.client.DispatchEx("PowerPoint.Application")
    try:
        pid = _app_pid(app)
        pres = app.Presentations.Open(source_path, ReadOnly=True, WithWindow=False)
        try:
            lines = []
            for index, slide in enumerate(pres.Slides, 1):
                lines.append(f"[Slide {index}]")
                for shape in slide.Shapes:
                    if not shape.HasTextFrame:
                        continue
                    frame = shape.TextFrame
                    if not frame.HasText:
                        continue
                    lines.append(frame.TextRange.Text)
            return "\n".join(lines)
        finally:
            pres.Close()
    finally:
        _quit_app(app, pid, "POWERPNT.EXE")


def _clean_msg_field(value):
    return (value or "").replace("\x00", "").strip()


def _human_size(num):
    if not num:
        return ""
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024:
            return f"{num:.0f} {unit}" if unit == "B" else f"{num:.1f} {unit}"
        num /= 1024
    return f"{num:.1f} TB"


def _guess_img_mime(name, mime):
    if mime:
        return mime
    ext = (name or "").rsplit(".", 1)[-1].lower()
    return {
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "bmp": "image/bmp",
        "tif": "image/tiff",
        "tiff": "image/tiff",
        "webp": "image/webp",
        "svg": "image/svg+xml",
    }.get(ext, "")


def _msg_attachments(msg):
    out = []
    for att in (list(getattr(msg, "attachments", None) or [])):
        name = ""
        try:
            name = _clean_msg_field(getattr(att, "longFilename", None) or getattr(att, "shortFilename", None))
        except Exception:
            name = ""
        if not name:
            try:
                name = _clean_msg_field(getattr(att, "displayName", None))
            except Exception:
                name = ""
        size = 0
        try:
            d = getattr(att, "data", None)
            if isinstance(d, bytes):
                size = len(d)
        except Exception:
            size = 0
        cid = ""
        try:
            cid = _clean_msg_field(getattr(att, "cid", None))
        except Exception:
            cid = ""
        mime = ""
        try:
            mime = _clean_msg_field(getattr(att, "mimetype", None))
        except Exception:
            mime = ""
        out.append({"name": name or "attachment", "size": size, "cid": cid, "mime": mime})
    return out


def _msg_render(source_path):
    import extract_msg

    msg = extract_msg.Message(source_path)
    try:
        atts = _msg_attachments(msg)
        cid_data = {}
        for att in (list(getattr(msg, "attachments", None) or [])):
            cid = ""
            try:
                cid = _clean_msg_field(getattr(att, "cid", None))
            except Exception:
                cid = ""
            if not cid:
                continue
            data = None
            try:
                d = getattr(att, "data", None)
                if isinstance(d, bytes):
                    data = d
            except Exception:
                data = None
            if not data:
                continue
            mime = _guess_img_mime(
                _clean_msg_field(getattr(att, "longFilename", None) or getattr(att, "shortFilename", None)),
                _clean_msg_field(getattr(att, "mimetype", None)),
            )
            cid_data[cid] = (mime, data)

        html = None
        try:
            raw = getattr(msg, "htmlBody", None)
            if raw:
                html = raw.decode("utf-8", errors="replace")
        except Exception:
            html = None

        if html and cid_data:
            def _inline(mt):
                item = cid_data.get(mt.group(1))
                if not item:
                    return mt.group(0)
                mime, data = item
                if not mime:
                    return mt.group(0)
                return 'src="data:%s;base64,%s"' % (mime, base64.b64encode(data).decode("ascii"))

            html = re.sub(r'src\s*=\s*["\']?cid:([^"\'> ]+)["\']?', _inline, html, flags=re.IGNORECASE)
        return {"html": html, "attachments": atts}
    finally:
        try:
            msg.close()
        except Exception:
            pass


def _extract_msg_text(source_path):
    import extract_msg

    msg = extract_msg.Message(source_path)
    try:
        lines = []
        sender = _clean_msg_field(str(getattr(msg, "sender", None) or ""))
        if sender:
            lines.append(f"From: {sender}")
        for label, attr in (("To", "to"), ("CC", "cc")):
            try:
                value = _clean_msg_field(getattr(msg, attr, None))
            except Exception:
                value = ""
            if value:
                lines.append(f"{label}: {value}")
        subject = _clean_msg_field(getattr(msg, "subject", None))
        if subject:
            lines.append(f"Subject: {subject}")
        try:
            date = _clean_msg_field(getattr(msg, "date", None))
        except Exception:
            date = ""
        if date:
            lines.append(f"Date: {date}")
        try:
            atts = _msg_attachments(msg)
        except Exception:
            atts = []
        if atts:
            lines.append(f"Attachments: {len(atts)}")
            for att in atts:
                size = _human_size(att.get("size"))
                lines.append(f"- {att['name']}" + (f" ({size})" if size else ""))
        html = ""
        try:
            raw_html = getattr(msg, "htmlBody", None)
            if isinstance(raw_html, bytes):
                html = raw_html.decode("utf-8", errors="replace").replace("\x00", "").strip()
            else:
                html = _clean_msg_field(raw_html)
        except Exception:
            html = ""
        body = ""
        try:
            body = _clean_msg_field(getattr(msg, "body", None)) or body
        except Exception:
            body = ""
        if not body and html:
            body = re.sub(r"<[^>]+>", " ", html).strip()
            body = re.sub(r"\s+", " ", body)
        links = []
        if html:
            links = re.findall(r"""(?:href|src)\s*=\s*["']?([^"'\s>]+)["']?""", html, flags=re.IGNORECASE)
        if body:
            links += re.findall(r"https?://[^\s<\"']+", body)
        links = [l for l in links if not l.startswith(("cid:", "data:", "#", "mailto:"))]
        seen = set()
        unique_links = []
        for link in links:
            if link not in seen:
                seen.add(link)
                unique_links.append(link)
        if unique_links:
            lines.append(f"Links: {len(unique_links)}")
            for link in unique_links:
                lines.append(f"- {link}")
        if body:
            lines.append("Body:")
            lines.append(body)
        return "\n".join(lines) or "(Empty email message)"
    finally:
        try:
            msg.close()
        except Exception:
            pass


def extract_text(source_path):
    _strip_zone_identifier(source_path)
    ext = os.path.splitext(source_path)[1].lower()
    if ext in IMAGE_EXTS:
        _ensure_deps(additional=("PIL", "pytesseract"), require_com=False)
        # 이미지 OCR: 텍스트만 반환 (호환), 좌표가 필요하면 extract_with_boxes 사용.
        # OCR 엔진 실패 시에는 메타데이터만 반환하고 500을 내지 않는다 (직접 보기로 읽으면 됨).
        try:
            return _extract_image_text_with_boxes(source_path)["text"]
        except Exception as exc:
            return f"{_describe_image(source_path)} (text extraction unavailable: {exc})"
    if ext not in SUPPORTED_EXTS and ext not in {".pdf", ".msg"}:
        raise ValueError(f"Unsupported document type: {ext}")
    if ext == ".pdf":
        _ensure_deps(additional=("pypdf",), require_com=False)
        return _extract_pdf_text(source_path)
    if ext == ".msg":
        _ensure_deps(additional=("extract_msg",), require_com=False)
        return _extract_msg_text(source_path)
    _ensure_deps()

    import pythoncom

    pythoncom.CoInitialize()
    try:
        if ext in DOC_EXTS:
            return _extract_word_text(source_path)
        if ext in XLS_EXTS:
            return _extract_excel_text(source_path)
        if ext in PPT_EXTS:
            return _extract_powerpoint_text(source_path)
        raise ValueError(f"Unsupported document type: {ext}")
    finally:
        pythoncom.CoUninitialize()


def text_cache_path(source_path):
    base = cache_path(source_path)
    return base[:-4] + ".text.txt"


def _match_positions(concat, find, occurrence):
    positions = []
    start = 0
    while True:
        i = concat.find(find, start)
        if i == -1:
            break
        positions.append((i, i + len(find)))
        start = i + len(find)
    if occurrence:
        if 0 < occurrence <= len(positions):
            return [positions[occurrence - 1]]
        return []
    return positions


def _replace_in_runs(runs, find, replacement, occurrence):
    concat = "".join(r.text for r in runs)
    if find not in concat:
        return 0
    targets = _match_positions(concat, find, occurrence)
    if not targets:
        return 0
    pos = 0
    done = 0
    for r in runs:
        rstart = pos
        rend = rstart + len(r.text)
        segs = []
        cursor = rstart
        for (s, e) in targets:
            if s >= rend:
                break
            if e <= rstart:
                continue
            if s < rstart:
                cursor = e
                continue
            if s > cursor:
                segs.append(r.text[cursor - rstart:s - rstart])
            segs.append(replacement)
            cursor = e
            done += 1
        if cursor < rend:
            segs.append(r.text[cursor - rstart:])
        r.text = "".join(segs)
        pos = rend
    return done


def _docx_insert_paragraph_after(p, text):
    from docx.text.paragraph import Paragraph
    from docx.oxml.ns import qn

    new_p = p._p.makeelement(qn("w:p"), {})
    p._p.addnext(new_p)
    new_para = Paragraph(new_p, p._parent)
    new_para.add_run(text)


def _docx_all_paragraphs(doc):
    paras = list(doc.paragraphs)

    def walk(tables):
        for table in tables:
            for row in table.rows:
                for cell in row.cells:
                    paras.extend(cell.paragraphs)
                    walk(cell.tables)

    walk(doc.tables)
    return paras


def _edit_docx(path, operations):
    import docx

    doc = docx.Document(path)
    paras = _docx_all_paragraphs(doc)
    results = []
    for op in operations:
        kind = op.get("op")
        applied = False
        if kind == "replace":
            find = op.get("find", "")
            if find:
                repl = op.get("replace", "")
                occurrence = op.get("occurrence") or 0
                budget = occurrence
                for p in paras:
                    if p.runs and find in p.text:
                        if occurrence:
                            made = _replace_in_runs(p.runs, find, repl, budget)
                            if made:
                                budget -= 1
                                applied = True
                            if budget <= 0:
                                break
                        else:
                            applied = _replace_in_runs(p.runs, find, repl, 0) > 0 or applied
        elif kind in ("insert_after", "insert_before"):
            find = op.get("find", "")
            if find:
                idx = op.get("occurrence") or 1
                for p in paras:
                    if find in p.text:
                        idx -= 1
                        if idx == 0:
                            if kind == "insert_after":
                                _docx_insert_paragraph_after(p, op.get("text", ""))
                            else:
                                p.insert_paragraph_before(op.get("text", ""))
                            applied = True
                            break
        elif kind == "append":
            doc.add_paragraph(op.get("text", ""))
            applied = True
        elif kind == "prepend":
            if doc.paragraphs:
                doc.paragraphs[0].insert_paragraph_before(op.get("text", ""))
                applied = True
        elif kind == "delete":
            find = op.get("find", "")
            if find:
                occurrence = op.get("occurrence") or 0
                budget = occurrence
                for p in paras:
                    if p.runs and find in p.text:
                        if occurrence:
                            made = _replace_in_runs(p.runs, find, "", budget)
                            if made:
                                budget -= 1
                                applied = True
                            if budget <= 0:
                                break
                        else:
                            applied = _replace_in_runs(p.runs, find, "", 0) > 0 or applied
        results.append({"op": kind, "applied": applied})
    doc.save(path)
    return results


def _cell_replace(ws, find, repl, occurrence, budget):
    for row in ws.iter_rows():
        for cell in row:
            if isinstance(cell.value, str) and find in cell.value:
                if occurrence:
                    if budget <= 0:
                        return budget
                    budget -= 1
                    cell.value = cell.value.replace(find, repl, 1)
                else:
                    cell.value = cell.value.replace(find, repl)
    return budget


def _edit_xlsx(path, operations):
    from openpyxl import load_workbook

    wb = load_workbook(path)
    results = []
    for op in operations:
        kind = op.get("op")
        applied = False
        if kind in ("replace", "delete"):
            find = op.get("find", "")
            if find:
                repl = "" if kind == "delete" else op.get("replace", "")
                occurrence = op.get("occurrence") or 0
                budget = occurrence
                for ws in wb.worksheets:
                    budget = _cell_replace(ws, find, repl, occurrence, budget)
                    if occurrence and budget <= 0:
                        break
                applied = True
        elif kind in ("insert_after", "insert_before"):
            find = op.get("find", "")
            if find:
                idx = op.get("occurrence") or 1
                for ws in wb.worksheets:
                    for row in ws.iter_rows():
                        for cell in row:
                            if isinstance(cell.value, str) and find in cell.value:
                                idx -= 1
                                if idx == 0:
                                    r = cell.row
                                    c = cell.column
                                    if kind == "insert_after":
                                        ws.insert_rows(r + 1)
                                        ws.cell(row=r + 1, column=c, value=op.get("text", ""))
                                    else:
                                        ws.insert_rows(r)
                                        ws.cell(row=r, column=c, value=op.get("text", ""))
                                    applied = True
                                    break
                        if applied:
                            break
                    if applied:
                        break
        elif kind == "append":
            wb.worksheets[0].append([op.get("text", "")])
            applied = True
        elif kind == "prepend":
            ws = wb.worksheets[0]
            ws.insert_rows(1)
            ws.cell(row=1, column=1, value=op.get("text", ""))
            applied = True
        results.append({"op": kind, "applied": applied})
    wb.save(path)
    return results


def _pptx_text_frames(prs):
    frames = []
    for slide in prs.slides:
        for shape in slide.shapes:
            if shape.has_text_frame:
                frames.append(shape.text_frame)
    return frames


def _edit_pptx(path, operations):
    from pptx import Presentation
    from pptx.util import Inches

    prs = Presentation(path)
    frames = _pptx_text_frames(prs)
    results = []
    for op in operations:
        kind = op.get("op")
        applied = False
        if kind in ("replace", "delete"):
            find = op.get("find", "")
            if find:
                repl = "" if kind == "delete" else op.get("replace", "")
                occurrence = op.get("occurrence") or 0
                budget = occurrence
                for tf in frames:
                    for para in tf.paragraphs:
                        runs = para.runs
                        if not runs or find not in "".join(r.text for r in runs):
                            continue
                        if occurrence:
                            made = _replace_in_runs(runs, find, repl, budget)
                            if made:
                                budget -= 1
                                applied = True
                            if budget <= 0:
                                break
                        else:
                            applied = _replace_in_runs(runs, find, repl, 0) > 0 or applied
                    if occurrence and budget <= 0:
                        break
        elif kind in ("insert_after", "insert_before"):
            find = op.get("find", "")
            if find:
                idx = op.get("occurrence") or 1
                for tf in frames:
                    paras = tf.paragraphs
                    for n, para in enumerate(paras):
                        if find in "".join(r.text for r in para.runs):
                            idx -= 1
                            if idx == 0:
                                if kind == "insert_after":
                                    if n + 1 < len(paras):
                                        paras[n + 1].insert_paragraph_before(op.get("text", ""))
                                    else:
                                        from pptx.oxml.ns import qn

                                        tf._txBody.append(tf._txBody.makeelement(qn("a:p"), {}))
                                        tf.paragraphs[-1].text = op.get("text", "")
                                else:
                                    para.insert_paragraph_before(op.get("text", ""))
                                applied = True
                                break
                    if applied:
                        break
        elif kind == "append":
            layout = prs.slide_layouts[6] if len(prs.slide_layouts) > 6 else prs.slide_layouts[0]
            slide = prs.slides.add_slide(layout)
            box = slide.shapes.add_textbox(Inches(0.5), Inches(0.5), Inches(9), Inches(5))
            box.text_frame.text = op.get("text", "")
            applied = True
        elif kind == "prepend":
            if frames and frames[0].paragraphs:
                frames[0].paragraphs[0].insert_paragraph_before(op.get("text", ""))
                applied = True
        results.append({"op": kind, "applied": applied})
    prs.save(path)
    return results


def _edit_word_com(path, operations):
    import win32com.client

    app = win32com.client.DispatchEx("Word.Application")
    app.Visible = False
    app.ScreenUpdating = False
    app.DisplayAlerts = False
    doc = app.Documents.Open(path)
    results = []
    try:
        for op in operations:
            kind = op.get("op")
            applied = False
            if kind in ("replace", "delete"):
                find = op.get("find", "")
                if find:
                    repl = "" if kind == "delete" else op.get("replace", "")
                    occurrence = op.get("occurrence") or 0
                    rng = doc.Content
                    f = rng.Find
                    f.ClearFormatting()
                    f.Replacement.ClearFormatting()
                    if occurrence == 0:
                        if f.Execute(FindText=find, ReplaceWith=repl, Replace=2):
                            applied = True
                    else:
                        count = 0
                        f.Text = find
                        f.Forward = True
                        f.Wrap = 0
                        while f.Execute():
                            count += 1
                            if count == occurrence:
                                rng.Text = repl
                                applied = True
                                break
                            rng.Collapse(1)
            elif kind in ("insert_after", "insert_before"):
                find = op.get("find", "")
                if find:
                    idx = op.get("occurrence") or 1
                    rng = doc.Content
                    f = rng.Find
                    f.ClearFormatting()
                    f.Text = find
                    f.Forward = True
                    f.Wrap = 0
                    count = 0
                    while f.Execute():
                        count += 1
                        if count == idx:
                            if kind == "insert_after":
                                rng.InsertAfter(op.get("text", ""))
                            else:
                                rng.InsertBefore(op.get("text", ""))
                            applied = True
                            break
                        rng.Collapse(1)
            elif kind == "append":
                rng = doc.Content
                rng.Collapse(1)
                rng.InsertAfter("\r\n" + op.get("text", ""))
                applied = True
            elif kind == "prepend":
                rng = doc.Content
                rng.Collapse(0)
                rng.InsertBefore(op.get("text", ""))
                applied = True
            results.append({"op": kind, "applied": applied})
        doc.Save()
    finally:
        doc.Close(False)
        _quit_app(app, _app_pid(app), "WINWORD.EXE")
    return results


def _edit_excel_com(path, operations):
    import win32com.client

    app = win32com.client.DispatchEx("Excel.Application")
    app.Visible = False
    app.ScreenUpdating = False
    app.DisplayAlerts = False
    app.EnableEvents = False
    app.AskToUpdateLinks = False
    app.DisplayStatusBar = False
    pid = _app_pid(app)
    wb = app.Workbooks.Open(path, UpdateLinks=0)
    results = []
    try:
        for op in operations:
            kind = op.get("op")
            applied = False
            if kind in ("replace", "delete"):
                find = op.get("find", "")
                if find:
                    repl = "" if kind == "delete" else op.get("replace", "")
                    occurrence = op.get("occurrence") or 0
                    budget = occurrence
                    for ws in wb.Worksheets:
                        used = ws.UsedRange
                        if used is None:
                            continue
                        rows = used.Rows.Count
                        cols = used.Columns.Count
                        for r in range(1, rows + 1):
                            for c in range(1, cols + 1):
                                cell = used.Cells(r, c)
                                value = None
                                try:
                                    value = cell.Value
                                except Exception:
                                    pass
                                if isinstance(value, str) and find in value:
                                    if occurrence:
                                        if budget <= 0:
                                            break
                                        budget -= 1
                                        cell.Value = value.replace(find, repl, 1)
                                    else:
                                        cell.Value = value.replace(find, repl)
                                    applied = True
                            if occurrence and budget <= 0:
                                break
                        if occurrence and budget <= 0:
                            break
            elif kind in ("insert_after", "insert_before"):
                find = op.get("find", "")
                if find:
                    idx = op.get("occurrence") or 1
                    for ws in wb.Worksheets:
                        used = ws.UsedRange
                        if used is None:
                            continue
                        rows = used.Rows.Count
                        cols = used.Columns.Count
                        found = False
                        for r in range(1, rows + 1):
                            for c in range(1, cols + 1):
                                value = None
                                try:
                                    value = used.Cells(r, c).Value
                                except Exception:
                                    pass
                                if isinstance(value, str) and find in value:
                                    idx -= 1
                                    if idx == 0:
                                        target = ws.Cells(r + 1 if kind == "insert_after" else r, 1)
                                        if kind == "insert_after":
                                            ws.Rows(r + 1).Insert()
                                        else:
                                            ws.Rows(r).Insert()
                                        ws.Cells(r + 1 if kind == "insert_after" else r, c).Value = op.get("text", "")
                                        applied = True
                                        found = True
                                        break
                            if found:
                                break
                        if found:
                            break
            elif kind == "append":
                ws = wb.Worksheets(1)
                last = ws.Cells(ws.Rows.Count, 1).End(-4162).Row
                ws.Cells(last + 1, 1).Value = op.get("text", "")
                applied = True
            elif kind == "prepend":
                ws = wb.Worksheets(1)
                ws.Rows(1).Insert()
                ws.Cells(1, 1).Value = op.get("text", "")
                applied = True
            results.append({"op": kind, "applied": applied})
        wb.Save()
    finally:
        wb.Close(False)
        _quit_app(app, pid, "EXCEL.EXE")
    return results


def _edit_powerpoint_com(path, operations):
    import win32com.client

    app = win32com.client.DispatchEx("PowerPoint.Application")
    pid = _app_pid(app)
    pres = app.Presentations.Open(path, WithWindow=False)
    results = []
    try:
        for op in operations:
            kind = op.get("op")
            applied = False
            if kind in ("replace", "delete"):
                find = op.get("find", "")
                if find:
                    repl = "" if kind == "delete" else op.get("replace", "")
                    occurrence = op.get("occurrence") or 0
                    budget = occurrence
                    for slide in pres.Slides:
                        for shape in slide.Shapes:
                            if not shape.HasTextFrame:
                                continue
                            tf = shape.TextFrame
                            if not tf.HasText:
                                continue
                            tr = tf.TextRange
                            txt = tr.Text
                            if find not in txt:
                                continue
                            if occurrence:
                                if budget <= 0:
                                    break
                                n = txt.find(find)
                                count = 1
                                while n != -1 and count < budget:
                                    count += 1
                                    n = txt.find(find, n + len(find))
                                if n != -1:
                                    tr.Text = txt[:n] + repl + txt[n + len(find):]
                                    budget -= 1
                                    applied = True
                                if budget <= 0:
                                    break
                            else:
                                tr.Text = txt.replace(find, repl)
                                applied = True
                        if occurrence and budget <= 0:
                            break
                    if occurrence and budget <= 0:
                        break
            elif kind in ("insert_after", "insert_before"):
                find = op.get("find", "")
                if find:
                    idx = op.get("occurrence") or 1
                    done = False
                    for slide in pres.Slides:
                        for shape in slide.Shapes:
                            if not shape.HasTextFrame:
                                continue
                            tf = shape.TextFrame
                            if not tf.HasText:
                                continue
                            tr = tf.TextRange
                            txt = tr.Text
                            n = txt.find(find)
                            if n == -1:
                                continue
                            idx -= 1
                            if idx == 0:
                                pos = n + len(find) if kind == "insert_after" else n
                                tr.Text = txt[:pos] + op.get("text", "") + txt[pos:]
                                applied = True
                                done = True
                                break
                        if done:
                            break
            elif kind == "append":
                slide = pres.Slides.Add(pres.Slides.Count + 1, 12)
                box = slide.Shapes.AddTextbox(1, 20, 20, 700, 400)
                box.TextFrame.TextRange.Text = op.get("text", "")
                applied = True
            elif kind == "prepend":
                slide = pres.Slides(1)
                found = False
                for shape in slide.Shapes:
                    if shape.HasTextFrame and shape.TextFrame.HasText:
                        tr = shape.TextFrame.TextRange
                        tr.Text = op.get("text", "") + tr.Text
                        applied = True
                        found = True
                        break
                if not found:
                    box = slide.Shapes.AddTextbox(1, 20, 20, 700, 400)
                    box.TextFrame.TextRange.Text = op.get("text", "")
                    applied = True
            results.append({"op": kind, "applied": applied})
        pres.Save()
    finally:
        pres.Close()
        _quit_app(app, pid, "POWERPNT.EXE")
    return results


def _edit_legacy(path, ext, operations):
    if ext in DOC_EXTS:
        return _edit_word_com(path, operations)
    if ext in XLS_EXTS:
        return _edit_excel_com(path, operations)
    return _edit_powerpoint_com(path, operations)


def edit_document(source_path, operations):
    _strip_zone_identifier(source_path)
    ext = os.path.splitext(source_path)[1].lower()
    if ext not in SUPPORTED_EXTS:
        raise ValueError(f"Unsupported document type: {ext}")

    if ext in {".docx", ".xlsx", ".pptx"}:
        if zipfile.is_zipfile(source_path):
            _ensure_deps(additional=({"docx": "docx", "xlsx": "openpyxl", "pptx": "pptx"}[ext],), require_com=False)
            if ext == ".docx":
                return _edit_docx(source_path, operations)
            if ext == ".xlsx":
                return _edit_xlsx(source_path, operations)
            return _edit_pptx(source_path, operations)
        _ensure_deps()
        return _edit_legacy(source_path, ext, operations)

    _ensure_deps()
    import pythoncom

    pythoncom.CoInitialize()
    try:
        return _edit_legacy(source_path, ext, operations)
    finally:
        pythoncom.CoUninitialize()


def _read_msg_attachment(source_path, index):
    import extract_msg

    msg = extract_msg.Message(source_path)
    try:
        atts = list(getattr(msg, "attachments", None) or [])
        if not atts or not (0 <= index < len(atts)):
            return "", None, ""
        att = atts[index]
        name = ""
        try:
            name = _clean_msg_field(getattr(att, "longFilename", None) or getattr(att, "shortFilename", None))
        except Exception:
            name = ""
        if not name:
            try:
                name = _clean_msg_field(getattr(att, "displayName", None))
            except Exception:
                name = ""
        data = None
        try:
            d = getattr(att, "data", None)
            if isinstance(d, bytes):
                data = d
        except Exception:
            data = None
        mime = ""
        try:
            mime = _clean_msg_field(getattr(att, "mimetype", None))
        except Exception:
            mime = ""
        return name or "attachment", data, mime
    finally:
        try:
            msg.close()
        except Exception:
            pass


_ACTIVITY = {"last": 0.0, "active": 0}
_ACTIVITY_LOCK = None


def _activity_lock():
    global _ACTIVITY_LOCK
    if _ACTIVITY_LOCK is None:
        import threading

        _ACTIVITY_LOCK = threading.Lock()
    return _ACTIVITY_LOCK


def _touch_activity(begin=True):
    """요청 시작/종료 기록 (유휴 종료 판단용)."""
    import time

    try:
        with _activity_lock():
            _ACTIVITY["last"] = time.time()
            _ACTIVITY["active"] += 1 if begin else -1
            if _ACTIVITY["active"] < 0:
                _ACTIVITY["active"] = 0
    except Exception:
        pass


def _ensure_single_instance():
    """이미 떠 있으면 조용히 종료 — 포트 경합·중복 상주를 막는다.
    뮤텍스라 크래시 잔재가 남지 않는다. 포트별로 구분 (dev 병행용)."""
    if os.name != "nt":
        return True
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32
        port = int(os.environ.get("DOC_CONVERTER_PORT", "8765"))
        handle = kernel32.CreateMutexW(None, True, f"opencode-doc-converter-{port}")
        if not handle:
            return True
        if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            kernel32.CloseHandle(handle)
            return False
        global _SINGLE_INSTANCE_HANDLE
        _SINGLE_INSTANCE_HANDLE = handle
        return True
    except Exception:
        return True


_SINGLE_INSTANCE_HANDLE = None


def _start_idle_watchdog(server, idle_seconds=900):
    """요청이 없으면 스스로 종료 — 탐색기를 닫아도 상주하던 메모리 반환.
    백단은 exit 이벤트로 감지하고 다음 요청에 다시 띄운다."""
    import threading
    import time

    _touch_activity(False)  # last=now으로 초기화 (부팅 직후 종료 방지)

    def watch():
        while True:
            try:
                time.sleep(60)
                with _activity_lock():
                    idle = time.time() - _ACTIVITY["last"]
                    active = _ACTIVITY["active"]
                if active <= 0 and idle >= idle_seconds:
                    try:
                        server.shutdown()
                    except Exception:
                        pass
                    return
            except Exception:
                return

    t = threading.Thread(target=watch, daemon=True)
    t.start()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("[doc-converter] " + (fmt % args) + "\n")

    def _json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self._json(200, {"ok": True})
        elif parsed.path == "/office/ops":
            if _office_list_ops is None:
                self._json(503, {"error": "office ops unavailable"})
                return
            self._json(200, {"ok": True, "ops": _office_list_ops()})
        else:
            self._json(404, {"error": "Not found"})

    def do_POST(self):
        _touch_activity(True)
        try:
            self._do_post_inner()
        finally:
            _touch_activity(False)

    def _do_post_inner(self):
        parsed = urlparse(self.path)
        if parsed.path == "/extract":
            self._handle_extract()
            return
        if parsed.path == "/attachment":
            self._handle_attachment()
            return
        if parsed.path == "/edit":
            self._handle_edit()
            return
        if parsed.path == "/office":
            self._handle_office()
            return
        if parsed.path != "/convert":
            self._json(404, {"error": "Not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
            source_path = payload.get("path")
            if not source_path or not os.path.isfile(source_path):
                self._json(400, {"error": "Invalid path"})
                return
            refresh = bool(payload.get("refresh"))
            pdf_path, cached = convert(source_path, refresh)
            self._json(200, {"pdfPath": pdf_path, "cached": cached})
        except Exception as exc:
            self._json(500, {"error": str(exc)})

    def _resolve_fallback(self, source_path):
        # 상대경로면 앞에 레포 붙여서 찾기 — 채팅은 레포 없이 chat_uploads/... 로 보내므로
        if not source_path or os.path.isfile(source_path):
            return source_path
        norm = source_path.replace("\\", "/")
        idx = norm.find("/repos/")
        if idx == -1:
            return source_path
        rel = norm[idx + len("/repos/"):].lstrip("/")
        repos_base = source_path[: idx + len("/repos/") - 1].replace("/", os.sep)
        if not os.path.isdir(repos_base):
            # cwd 기준 대체 base도 시도 (dev/release 차이)
            for base in [os.path.join(os.getcwd(), "workspace", "repos"), os.path.join(os.getcwd(), "release", "workspace", "repos")]:
                if os.path.isdir(base):
                    repos_base = base
                    break
        if not os.path.isdir(repos_base):
            return source_path
        # rel이 aaa/... 처럼 이미 레포 포함이면 앞에서 isfile 체크에서 이미 걸러졌으므로 여기선 레포 없이 온 경우만 처리
        # 예: chat_uploads/file.pdf, src/file.ts → repos/*/rel 에서 탐색
        first = rel.split("/")[0] if rel else ""
        if first and os.path.isdir(os.path.join(repos_base, first)):
            # 이미 레포 포함 경로인데 못 찾은 경우 — dev/release 대체 base에서 재시도
            for base in [os.path.join(os.getcwd(), "workspace", "repos"), os.path.join(os.getcwd(), "release", "workspace", "repos"), os.path.join(os.getcwd(), "..", "workspace", "repos")]:
                if not os.path.isdir(base):
                    continue
                cand = os.path.join(base, rel.replace("/", os.sep))
                if os.path.isfile(cand):
                    return cand
            return source_path
        # 레포 없이 온 경우: 모든 레포에서 rel 탐색
        try:
            for entry in os.listdir(repos_base):
                cand = os.path.join(repos_base, entry, rel.replace("/", os.sep))
                if os.path.isfile(cand):
                    return cand
        except Exception:
            pass
        # 그래도 못 찾으면 대체 base에서도 동일 탐색
        for base in [os.path.join(os.getcwd(), "workspace", "repos"), os.path.join(os.getcwd(), "release", "workspace", "repos")]:
            if base == repos_base or not os.path.isdir(base):
                continue
            try:
                for entry in os.listdir(base):
                    cand = os.path.join(base, entry, rel.replace("/", os.sep))
                    if os.path.isfile(cand):
                        return cand
            except Exception:
                pass
        return source_path

    def _handle_extract(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
            source_path = payload.get("path")
            # fallback: chat_uploads 단독 경로 호환
            if source_path and not os.path.isfile(source_path):
                source_path = self._resolve_fallback(source_path)
            if not source_path or not os.path.isfile(source_path):
                self._json(400, {"error": "Invalid path"})
                return
            out_path = text_cache_path(source_path)
            data = None
            if os.path.exists(out_path):
                if payload.get("refresh"):
                    try:
                        os.remove(out_path)
                    except OSError:
                        pass
                else:
                    try:
                        data = open(out_path, "r", encoding="utf-8").read()
                    except Exception:
                        data = None
            ext = os.path.splitext(source_path)[1].lower()
            if data is None:
                # 이미지 OCR은 텍스트 캐시와 별도로 처리 (박스 정보는 파일로 따로 캐시).
                # OCR 실패해도 500이 아니라 메타데이터로 200 응답 — 직접 보기로 읽으면 된다.
                if ext in IMAGE_EXTS:
                    try:
                        ocr = _extract_image_text_with_boxes(source_path)
                        data = ocr["text"]
                        # 박스도 텍스트 캐시 옆에 json으로 저장 (재요청 시 재OCR 방지)
                        try:
                            with open(out_path + ".ocr.json", "w", encoding="utf-8") as jf:
                                json.dump(ocr, jf, ensure_ascii=False)
                        except Exception:
                            pass
                        # 응답에 박스 포함
                        resp = {"text": data, "fileName": os.path.basename(source_path), "ocr": ocr}
                        if ext == ".msg":
                            try:
                                resp["msg"] = _msg_render(source_path)
                            except Exception:
                                resp["msg"] = {"html": None, "attachments": []}
                        self._json(200, resp)
                        return
                    except Exception as exc:
                        data = f"{_describe_image(source_path)} (text extraction unavailable: {exc})"
                        _atomic_write_text(out_path, data)
                if data is None:
                    data = extract_text(source_path)
                    _atomic_write_text(out_path, data)
            # 캐시 히트인데 이미지였으면 박스 파일도 같이 반환
            resp = {"text": data, "fileName": os.path.basename(source_path)}
            if ext in IMAGE_EXTS:
                try:
                    with open(out_path + ".ocr.json", "r", encoding="utf-8") as jf:
                        resp["ocr"] = json.load(jf)
                except Exception:
                    pass
            if ext == ".msg":
                try:
                    resp["msg"] = _msg_render(source_path)
                except Exception:
                    resp["msg"] = {"html": None, "attachments": []}
            self._json(200, resp)
        except Exception as exc:
            self._json(500, {"error": str(exc)})

    def _handle_attachment(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
            source_path = payload.get("path")
            index = payload.get("index")
            if not source_path or not os.path.isfile(source_path):
                self._json(400, {"error": "Invalid path"})
                return
            try:
                index = int(index)
            except (TypeError, ValueError):
                self._json(400, {"error": "Invalid attachment index"})
                return
            name, data, mime = _read_msg_attachment(source_path, index)
            if data is None:
                self._json(404, {"error": "Attachment not found"})
                return
            self.send_response(200)
            self.send_header("Content-Type", mime or "application/octet-stream")
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(name)}")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception as exc:
            self._json(500, {"error": str(exc)})

    def _handle_edit(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
            source_path = payload.get("path")
            operations = payload.get("operations")
            if not source_path or not os.path.isfile(source_path):
                self._json(400, {"error": "Invalid path"})
                return
            if not isinstance(operations, list) or not operations:
                self._json(400, {"error": "No operations provided"})
                return
            results = edit_document(source_path, operations)
            self._json(200, {"edited": True, "fileName": os.path.basename(source_path), "results": results})
        except Exception as exc:
            self._json(500, {"error": str(exc)})

    def _handle_office(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
            source_path = payload.get("path")
            op = payload.get("op")
            params = payload.get("params") or {}
            if not source_path or not isinstance(op, str) or not op:
                self._json(400, {"error": "Invalid path or op"})
                return
            if _run_office_op is None:
                self._json(503, {"error": "office ops unavailable"})
                return
            if not isinstance(params, dict):
                self._json(400, {"error": "params must be an object"})
                return
            source_path = os.path.abspath(source_path)
            if _configure_ppt_render is not None:
                _configure_ppt_render(convert)
            result = _run_office_op(source_path, op, params)
            self._json(200, {"ok": True, **result})
        except FileNotFoundError as exc:
            self._json(404, {"error": f"File not found: {exc}"})
        except (ValueError, IndexError, KeyError) as exc:
            self._json(400, {"error": str(exc)})
        except Exception as exc:
            self._json(500, {"error": str(exc)})


ENV_FILE_NAME = ".env"

# load_env_file이 채우는 키 접두사 (무관한 키 유입 방지, setdefault — 실 env 우선).
_MANAGED_ENV_PREFIXES = ("OPCODE_", "OFFICE_", "TESSDATA_PREFIX", "DOC_CONVERTER_PORT")


def _exe_or_script_dir():
    import sys
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


def _parse_dotenv(path, include_commented=False):
    out = {}
    with open(path, encoding="utf-8-sig") as fh:
        for line in fh:
            line = line.strip()
            if not line or "=" not in line:
                continue
            commented = line.startswith("#")
            if commented and not include_commented:
                continue
            if commented:
                line = line[1:].strip()
                if "=" not in line:
                    continue
            key, _, value = line.partition("=")
            key = key.strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            if key:
                out[key] = value
    return out


def load_env_file():
    """cwd → exe/스크립트 dir 순으로 .env를 찾아 allowlist 키만 보충한다."""
    for directory in (os.getcwd(), _exe_or_script_dir()):
        candidate = os.path.join(directory, ENV_FILE_NAME)
        if not os.path.isfile(candidate):
            continue
        try:
            pairs = _parse_dotenv(candidate)
        except OSError:
            continue
        for key, value in pairs.items():
            if key.startswith(_MANAGED_ENV_PREFIXES):
                os.environ.setdefault(key, value)
        return candidate
    return None


def _gen_env_entries(root):
    """(key, value, active) — ROOT만 활성, 나머지는 주석(필요시 해제)."""
    return [
        ("OPCODE_WEBUI_ROOT", root, True),
        ("DOC_CONVERTER_PORT", "8765", False),
        ("TESSDATA_PREFIX", os.path.join(root, "bin", "tesseract", "tessdata"), False),
    ]


def cmd_gen_env(target_dir=None):
    """`doc-converter gen-env [dir]` — dir/.env 생성(없으면), 부족 키만 추가.

    경로 지정이 없으면 실행한 곳(cwd). 기존 파일·값은 건드리지 않는다.
    """
    import datetime
    directory = os.path.abspath(target_dir or os.getcwd())
    os.makedirs(directory, exist_ok=True)
    path = os.path.join(directory, ENV_FILE_NAME)
    existing = set()
    if os.path.isfile(path):
        try:
            # 주석 키(# KEY=)도 존재로 쳐야 재실행 시 중복 추가가 안 된다
            existing = set(_parse_dotenv(path, include_commented=True))
        except OSError:
            existing = set()
    lines = []
    if not os.path.isfile(path) or not existing:
        lines.append(f"# generated by `doc-converter gen-env` on {datetime.datetime.now().isoformat(timespec='seconds')}")
    added = []
    suggested = []
    for key, value, active in _gen_env_entries(directory):
        if key in existing:
            continue
        lines.append(f"{key}={value}" if active else f"# {key}={value}")
        (added if active else suggested).append(key)
    if lines:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
    detail = ", ".join(added) if added else "nothing to add"
    if suggested:
        detail += f" (optional, commented: {', '.join(suggested)})"
    print(f"{path} ({'created' if not existing else 'updated'}: {detail})")
    return path


def main():
    import sys
    argv = sys.argv[1:]
    if argv and argv[0] == "gen-env":
        cmd_gen_env(argv[1] if len(argv) > 1 else None)
        return
    if argv and argv[0] in ("-h", "--help", "help"):
        print("usage: doc-converter [gen-env [dir]]  (default: serve HTTP :8765)")
        return
    load_env_file()
    _reap_stale()
    if not _ensure_single_instance():
        print("another doc-converter is already running; exiting")
        return
    port = int(os.environ.get("DOC_CONVERTER_PORT", "8765"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    _start_idle_watchdog(server)
    server.serve_forever()


if __name__ == "__main__":
    main()
