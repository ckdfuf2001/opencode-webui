from __future__ import annotations

import json
import os
from datetime import date, datetime, time
from typing import Any, Callable


def _pt(value: Any) -> float | None:
    return None if value is None else round(int(value) / 12700, 2)


def _emu(value: Any) -> int:
    return int(round(float(value) * 12700))


def _require_file(path: str) -> None:
    if not path or not os.path.isfile(path):
        raise FileNotFoundError(path or "(empty path)")


def _ensure_parent(path: str) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)


def _aux_path(base_file: str, value: Any) -> str:
    if not value:
        raise ValueError("missing auxiliary file path")
    raw = str(value)
    if os.path.isabs(raw) and os.path.isfile(raw):
        return raw
    bases = [os.path.dirname(os.path.abspath(base_file)), os.getcwd()]
    for base in bases:
        candidate = os.path.abspath(os.path.join(base, raw))
        if os.path.isfile(candidate):
            return candidate
    raise FileNotFoundError(raw)


def _int_param(params: dict[str, Any], key: str, default: int) -> int:
    value = params.get(key, default)
    return int(value)


def _rgb(value: Any):
    from pptx.dml.color import RGBColor

    text = str(value or "").lstrip("#")
    if len(text) != 6:
        raise ValueError(f"invalid color: {value}")
    return RGBColor(int(text[0:2], 16), int(text[2:4], 16), int(text[4:6], 16))


def _ppt_load(path: str):
    _require_file(path)
    from pptx import Presentation

    return Presentation(path)


def _ppt_slides(prs) -> list[Any]:
    return list(prs.slides)


def _ppt_slide(prs, index: Any):
    slides = _ppt_slides(prs)
    idx = int(index) - 1
    if idx < 0 or idx >= len(slides):
        raise IndexError(f"slide index out of range: {index}")
    return slides[idx]


def _ppt_title(slide) -> str:
    try:
        if slide.shapes.title is not None:
            return slide.shapes.title.text
    except Exception:
        pass
    return ""


def _ppt_shape_dict(shape) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": shape.shape_id,
        "name": shape.name,
        "type": str(shape.shape_type),
        "left": _pt(getattr(shape, "left", None)),
        "top": _pt(getattr(shape, "top", None)),
        "width": _pt(getattr(shape, "width", None)),
        "height": _pt(getattr(shape, "height", None)),
    }
    try:
        if shape.has_text_frame:
            out["text"] = shape.text_frame.text
    except Exception:
        pass
    try:
        if shape.has_table:
            table = shape.table
            out["table"] = {
                "rows": len(table.rows),
                "cols": len(table.columns),
                "data": [[cell.text for cell in row.cells] for row in table.rows],
            }
    except Exception:
        pass
    try:
        if shape.has_chart:
            out["chart"] = True
    except Exception:
        pass
    return out


def _ppt_move(prs, source: int, target: int) -> None:
    id_list = prs.slides._sldIdLst
    items = list(id_list)
    if source < 0 or source >= len(items) or target < 0 or target >= len(items):
        raise IndexError("slide move index out of range")
    item = items[source]
    id_list.remove(item)
    id_list.insert(target, item)


def _ppt_index(prs, slide) -> int:
    return _ppt_slides(prs).index(slide) + 1


def _replace_text_frame(text_frame, old: str, new: str, match_case: bool) -> int:
    changed = 0
    for paragraph in text_frame.paragraphs:
        hit = old in paragraph.text if match_case else old.lower() in paragraph.text.lower()
        if not hit:
            continue
        replaced_runs = False
        for run in paragraph.runs:
            source = run.text
            if match_case:
                if old in source:
                    run.text = source.replace(old, new)
                    replaced_runs = True
            else:
                lowered = source.lower()
                needle = old.lower()
                if needle in lowered:
                    pieces = []
                    start = 0
                    while True:
                        pos = lowered.find(needle, start)
                        if pos < 0:
                            pieces.append(source[start:])
                            break
                        pieces.append(source[start:pos])
                        pieces.append(new)
                        start = pos + len(old)
                    run.text = "".join(pieces)
                    replaced_runs = True
        if not replaced_runs:
            text = paragraph.text
            paragraph.text = text.replace(old, new) if match_case else _ireplace(text, old, new)
        changed += 1
    return changed


def _ireplace(text: str, old: str, new: str) -> str:
    lowered = text.lower()
    needle = old.lower()
    out = []
    start = 0
    while True:
        pos = lowered.find(needle, start)
        if pos < 0:
            out.append(text[start:])
            return "".join(out)
        out.append(text[start:pos])
        out.append(new)
        start = pos + len(old)


def ppt_get_presentation_info(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    return {
        "slides": len(prs.slides),
        "width": _pt(prs.slide_width),
        "height": _pt(prs.slide_height),
        "path": path,
    }


def ppt_list_slides(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slides = [
        {
            "index": i,
            "title": _ppt_title(slide),
            "layout": slide.slide_layout.name,
            "shapes": len(slide.shapes),
        }
        for i, slide in enumerate(prs.slides, 1)
    ]
    return {"slides": slides}


def ppt_get_slide_content(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", params.get("slide", 1)))
    notes = ""
    try:
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame.text
    except Exception:
        notes = ""
    return {
        "index": _ppt_index(prs, slide),
        "title": _ppt_title(slide),
        "notes": notes,
        "shapes": [_ppt_shape_dict(shape) for shape in slide.shapes],
    }


def ppt_add_slide(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    layouts = list(prs.slide_layouts)
    raw_layout = params.get("layout")
    layout = None
    if isinstance(raw_layout, int):
        layout = layouts[raw_layout] if 0 <= raw_layout < len(layouts) else None
    elif raw_layout is not None:
        wanted = str(raw_layout).strip().lower()
        layout = next((item for item in layouts if item.name.lower() == wanted), None)
    if layout is None:
        layout = layouts[6] if len(layouts) > 6 else layouts[0]
    slide = prs.slides.add_slide(layout)
    if params.get("index") is not None:
        _ppt_move(prs, len(prs.slides) - 1, max(0, min(_int_param(params, "index", 1) - 1, len(prs.slides) - 1)))
    if params.get("title") and slide.shapes.title is not None:
        slide.shapes.title.text = str(params["title"])
    prs.save(path)
    return {"index": _ppt_index(prs, slide), "layout": layout.name}


def ppt_delete_slide(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    index = _int_param(params, "slide_index", _int_param(params, "slide", 1)) - 1
    slides = _ppt_slides(prs)
    if index < 0 or index >= len(slides):
        raise IndexError(f"slide index out of range: {index + 1}")
    if len(slides) <= 1:
        raise ValueError("cannot delete the last slide")
    id_list = prs.slides._sldIdLst
    item = list(id_list)[index]
    rel_id = item.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
    if rel_id:
        prs.part.drop_rel(rel_id)
    id_list.remove(item)
    prs.save(path)
    return {"deleted": index + 1, "slides": len(prs.slides)}


def ppt_reorder_slide(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    source = _int_param(params, "from_index", 1) - 1
    target = _int_param(params, "to_index", 1) - 1
    _ppt_move(prs, source, target)
    prs.save(path)
    return {"from": source + 1, "to": target + 1}


def ppt_set_title(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    if slide.shapes.title is None:
        raise ValueError("slide has no title placeholder")
    slide.shapes.title.text = str(params.get("text", ""))
    prs.save(path)
    return {"slide": _ppt_index(prs, slide), "title": slide.shapes.title.text}


def ppt_add_textbox(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.enum.text import PP_ALIGN
    from pptx.util import Pt

    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    box = slide.shapes.add_textbox(
        Pt(float(params.get("left", 50))),
        Pt(float(params.get("top", 50))),
        Pt(float(params.get("width", 400))),
        Pt(float(params.get("height", 100))),
    )
    frame = box.text_frame
    frame.word_wrap = True
    frame.text = str(params.get("text", ""))
    align = {"left": PP_ALIGN.LEFT, "center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT, "justify": PP_ALIGN.JUSTIFY}.get(
        str(params.get("align", "")).lower()
    )
    for paragraph in frame.paragraphs:
        if align is not None:
            paragraph.alignment = align
        for run in paragraph.runs:
            if params.get("font_size") is not None:
                run.font.size = Pt(float(params["font_size"]))
            if params.get("bold") is not None:
                run.font.bold = bool(params["bold"])
            if params.get("color"):
                run.font.color.rgb = _rgb(params["color"])
    prs.save(path)
    return {"shape_id": box.shape_id, "name": box.name}


def ppt_set_speaker_notes(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    slide.notes_slide.notes_text_frame.text = str(params.get("text", ""))
    prs.save(path)
    return {"slide": _ppt_index(prs, slide)}


def ppt_find_replace_text(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    old = str(params.get("old_text", ""))
    new = str(params.get("new_text", ""))
    if not old:
        raise ValueError("old_text is required")
    match_case = bool(params.get("match_case", False))
    slide_index = params.get("slide_index")
    targets = [_ppt_slide(prs, slide_index)] if slide_index is not None else _ppt_slides(prs)
    changed = 0
    for slide in targets:
        for shape in slide.shapes:
            try:
                if shape.has_text_frame:
                    changed += _replace_text_frame(shape.text_frame, old, new, match_case)
            except Exception:
                pass
            try:
                if shape.has_table:
                    for row in shape.table.rows:
                        for cell in row.cells:
                            changed += _replace_text_frame(cell.text_frame, old, new, match_case)
            except Exception:
                pass
    prs.save(path)
    return {"replaced": changed}


def ppt_create_presentation(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx import Presentation

    template = params.get("template")
    prs = Presentation(_aux_path(path, template)) if template else Presentation()
    _ensure_parent(path)
    prs.save(path)
    return {"path": path, "slides": len(prs.slides)}


def _ppt_shape_ref(slide, value: Any):
    if value is None or value == "":
        raise ValueError("shape is required")
    if isinstance(value, int) or (isinstance(value, str) and value.isdigit()):
        wanted = int(value)
        for shape in slide.shapes:
            if shape.shape_id == wanted:
                return shape
        raise KeyError(f"shape not found: {value}")
    ref = str(value)
    if ref.lower() == "title":
        if slide.shapes.title is None:
            raise KeyError("slide has no title placeholder")
        return slide.shapes.title
    if ref.lower() == "content":
        for placeholder in slide.placeholders:
            if placeholder.placeholder_format.idx == 1:
                return placeholder
    for shape in slide.shapes:
        if shape.name == ref:
            return shape
    raise KeyError(f"shape not found: {value}")


def _ppt_style_text(shape, params: dict[str, Any], paragraph_index: int | None = None) -> int:
    from pptx.util import Pt

    if not getattr(shape, "has_text_frame", False):
        raise ValueError("shape has no text frame")
    paragraphs = list(shape.text_frame.paragraphs)
    if paragraph_index is not None:
        idx = paragraph_index - 1
        if idx < 0 or idx >= len(paragraphs):
            raise IndexError(f"paragraph index out of range: {paragraph_index}")
        paragraphs = [paragraphs[idx]]
    align = {"left": 1, "center": 2, "right": 3, "justify": 4}.get(str(params.get("align", "")).lower())
    from pptx.enum.text import PP_ALIGN

    align_map = {"left": PP_ALIGN.LEFT, "center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT, "justify": PP_ALIGN.JUSTIFY}
    touched = 0
    for paragraph in paragraphs:
        if align is not None:
            paragraph.alignment = align_map[str(params["align"]).lower()]
        targets = list(paragraph.runs) or [paragraph]
        for target in targets:
            font = target.font
            if params.get("font_size") is not None:
                font.size = Pt(float(params["font_size"]))
            if params.get("bold") is not None:
                font.bold = bool(params["bold"])
            if params.get("italic") is not None:
                font.italic = bool(params["italic"])
            if params.get("underline") is not None:
                font.underline = bool(params["underline"])
            if params.get("font_name"):
                font.name = str(params["font_name"])
            if params.get("color"):
                font.color.rgb = _rgb(params["color"])
            touched += 1
    return touched


def _rewrite_zip_member(path: str, member: str, transform) -> None:
    import zipfile

    tmp = path + ".tmp-office-op"
    with zipfile.ZipFile(path, "r") as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == member:
                data = transform(data)
            zout.writestr(item, data)
    os.replace(tmp, path)


def _theme_member(path: str) -> str:
    import zipfile

    with zipfile.ZipFile(path, "r") as archive:
        names = [n for n in archive.namelist() if n.startswith("ppt/theme/theme") and n.endswith(".xml")]
    if not names:
        raise ValueError("presentation has no theme part")
    return sorted(names)[0]


def _theme_root(path: str):
    import zipfile
    from xml.etree import ElementTree

    member = _theme_member(path)
    with zipfile.ZipFile(path, "r") as archive:
        return member, ElementTree.fromstring(archive.read(member))


def ppt_get_theme(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from xml.etree import ElementTree

    member, root = _theme_root(path)
    ns = {"a": "http://schemas.openxmlformats.org/drawingml/2006/main"}
    colors: dict[str, str] = {}
    clr_scheme = root.find(".//a:clrScheme", ns)
    if clr_scheme is not None:
        for item in list(clr_scheme):
            name = item.tag.split("}")[-1]
            value = None
            for child in list(item):
                tag = child.tag.split("}")[-1]
                value = (child.get("lastClr") or child.get("val")) if tag == "sysClr" else child.get("val")
                if value:
                    break
            colors[name] = value or ""
    fonts: dict[str, str] = {}
    for key, tag in (("major", "majorFont"), ("minor", "minorFont")):
        node = root.find(f".//a:{tag}/a:latin", ns)
        if node is not None:
            fonts[key] = node.get("typeface") or ""
    return {"themePart": member, "colors": colors, "fonts": fonts}


def ppt_set_theme_colors(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from xml.etree import ElementTree

    colors = params.get("colors") or {}
    if not isinstance(colors, dict) or not colors:
        raise ValueError("colors object is required")
    aliases = {
        "text1": "dk1", "background1": "lt1",
        "text2": "dk2", "background2": "lt2",
        "dark1": "dk1", "light1": "lt1", "dark2": "dk2", "light2": "lt2",
        "hyperlink": "hlink", "followed_hyperlink": "folHlink",
    }
    member, root = _theme_root(path)
    a_ns = "http://schemas.openxmlformats.org/drawingml/2006/main"
    ElementTree.register_namespace("a", a_ns)
    clr_scheme = root.find(f".//{{{a_ns}}}clrScheme")
    if clr_scheme is None:
        raise ValueError("theme has no color scheme")
    changed = []
    for raw_name, value in colors.items():
        key = aliases.get(str(raw_name), str(raw_name))
        target = None
        for item in list(clr_scheme):
            if item.tag.split("}")[-1] == key:
                target = item
                break
        if target is None:
            continue
        for child in list(target):
            target.remove(child)
        color = ElementTree.SubElement(target, f"{{{a_ns}}}srgbClr")
        color.set("val", str(value).lstrip("#").upper())
        changed.append(key)
    data = ElementTree.tostring(root, encoding="utf-8", xml_declaration=True)
    _rewrite_zip_member(path, member, lambda _old: data)
    return {"changed": changed}


def ppt_set_theme_fonts(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from xml.etree import ElementTree

    member, root = _theme_root(path)
    a_ns = "http://schemas.openxmlformats.org/drawingml/2006/main"
    ElementTree.register_namespace("a", a_ns)
    changed = {}
    for key, tag in (("major", "majorFont"), ("minor", "minorFont")):
        value = params.get(key)
        if not value:
            continue
        node = root.find(f".//{{{a_ns}}}{tag}/{{{a_ns}}}latin")
        if node is not None:
            node.set("typeface", str(value))
            changed[key] = str(value)
    data = ElementTree.tostring(root, encoding="utf-8", xml_declaration=True)
    _rewrite_zip_member(path, member, lambda _old: data)
    return {"changed": changed}


def ppt_add_image(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.util import Pt

    image_path = _aux_path(path, params.get("image_path"))
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    kwargs = {}
    if params.get("width") is not None:
        kwargs["width"] = Pt(float(params["width"]))
    if params.get("height") is not None:
        kwargs["height"] = Pt(float(params["height"]))
    picture = slide.shapes.add_picture(image_path, Pt(float(params.get("left", 50))), Pt(float(params.get("top", 50))), **kwargs)
    prs.save(path)
    return {"shape_id": picture.shape_id, "name": picture.name, "left": _pt(picture.left), "top": _pt(picture.top), "width": _pt(picture.width), "height": _pt(picture.height)}


def ppt_add_table(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.util import Pt

    data = params.get("data") or []
    if not isinstance(data, list) or not data:
        raise ValueError("data must be a non-empty 2D array")
    rows = int(params.get("rows") or len(data))
    cols = int(params.get("cols") or max(len(r) for r in data if isinstance(r, list)))
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = slide.shapes.add_table(rows, cols, Pt(float(params.get("left", 50))), Pt(float(params.get("top", 50))), Pt(float(params.get("width", 500))), Pt(float(params.get("height", 250))))
    table = shape.table
    for r, row in enumerate(data):
        if r >= rows or not isinstance(row, list):
            continue
        for c, value in enumerate(row):
            if c >= cols:
                continue
            cell = table.cell(r, c)
            cell.text = "" if value is None else str(value)
            if r == 0:
                for paragraph in cell.text_frame.paragraphs:
                    for run in paragraph.runs:
                        run.font.bold = True
    prs.save(path)
    return {"shape_id": shape.shape_id, "rows": rows, "cols": cols}


def ppt_add_shape(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.util import Pt

    aliases = {"triangle": "ISOSCELES_TRIANGLE", "star": "STAR_5_POINT", "arrow_right": "RIGHT_ARROW", "callout": "ROUNDED_RECTANGULAR_CALLOUT"}
    raw_type = str(params.get("shape_type", "rectangle"))
    member = aliases.get(raw_type, raw_type.upper())
    shape_type = getattr(MSO_SHAPE, member, MSO_SHAPE.RECTANGLE)
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = slide.shapes.add_shape(shape_type, Pt(float(params.get("left", 50))), Pt(float(params.get("top", 50))), Pt(float(params.get("width", 200))), Pt(float(params.get("height", 100))))
    fill_color = params.get("fill_color")
    if fill_color:
        if str(fill_color).lower() == "none":
            shape.fill.background()
        else:
            shape.fill.solid()
            shape.fill.fore_color.rgb = _rgb(fill_color)
    line_color = params.get("line_color")
    if line_color:
        if str(line_color).lower() == "none":
            shape.line.fill.background()
        else:
            shape.line.color.rgb = _rgb(line_color)
            if params.get("line_width") is not None:
                shape.line.width = Pt(float(params["line_width"]))
    if params.get("text") is not None:
        shape.text_frame.text = str(params["text"])
        _ppt_style_text(shape, params)
    prs.save(path)
    return {"shape_id": shape.shape_id, "name": shape.name}


def ppt_delete_shape(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("shape", params.get("shape_id")))
    element = shape._element
    element.getparent().remove(element)
    prs.save(path)
    return {"deleted": shape.shape_id}


def ppt_set_shape_position(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.util import Pt

    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("shape", params.get("shape_id")))
    for key in ("left", "top", "width", "height"):
        if params.get(key) is not None:
            setattr(shape, key, Pt(float(params[key])))
    if params.get("rotation") is not None:
        shape.rotation = float(params["rotation"])
    prs.save(path)
    return {"shape_id": shape.shape_id, "left": _pt(shape.left), "top": _pt(shape.top), "width": _pt(shape.width), "height": _pt(shape.height), "rotation": shape.rotation}


def ppt_set_shape_format(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.enum.dml import MSO_LINE_DASH_STYLE
    from pptx.util import Pt

    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("shape", params.get("shape_id")))
    if params.get("fill_color") is not None:
        if str(params["fill_color"]).lower() == "none":
            shape.fill.background()
        else:
            shape.fill.solid()
            shape.fill.fore_color.rgb = _rgb(params["fill_color"])
    if params.get("gradient_from") and params.get("gradient_to"):
        shape.fill.gradient()
        stops = shape.fill.gradient_stops
        stops[0].color.rgb = _rgb(params["gradient_from"])
        stops[0].position = 0.0
        stops[1].color.rgb = _rgb(params["gradient_to"])
        stops[1].position = 1.0
        angle = {"horizontal": 0, "vertical": 90, "diagonal_up": 45, "diagonal_down": 135}.get(str(params.get("gradient_style", "horizontal")))
        if angle is not None:
            shape.fill.gradient_angle = angle
    if params.get("line_color") is not None:
        if str(params["line_color"]).lower() == "none":
            shape.line.fill.background()
        else:
            shape.line.color.rgb = _rgb(params["line_color"])
    if params.get("line_width") is not None:
        shape.line.width = Pt(float(params["line_width"]))
    if params.get("line_dash"):
        dash = {"solid": MSO_LINE_DASH_STYLE.SOLID, "dash": MSO_LINE_DASH_STYLE.DASH, "round_dot": MSO_LINE_DASH_STYLE.ROUND_DOT, "long_dash": MSO_LINE_DASH_STYLE.LONG_DASH}.get(str(params["line_dash"]))
        if dash is not None:
            shape.line.dash_style = dash
    if params.get("corner_radius") is not None and len(getattr(shape, "adjustments", [])) > 0:
        shape.adjustments[0] = float(params["corner_radius"])
    prs.save(path)
    return {"shape_id": shape.shape_id}


def ppt_set_text_style(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("shape", params.get("shape_id")))
    paragraph = params.get("paragraph")
    touched = _ppt_style_text(shape, params, int(paragraph) if paragraph is not None else None)
    prs.save(path)
    return {"shape_id": shape.shape_id, "touched": touched}


def _ppt_bounds(shapes, prs, relative: bool):
    if relative:
        return 0.0, 0.0, float(prs.slide_width), float(prs.slide_height)
    left = min(float(s.left) for s in shapes)
    top = min(float(s.top) for s in shapes)
    right = max(float(s.left) + float(s.width) for s in shapes)
    bottom = max(float(s.top) + float(s.height) for s in shapes)
    return left, top, right - left, bottom - top


def ppt_align_shapes(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    refs = params.get("shape_ids") or params.get("shapes") or []
    shapes = [_ppt_shape_ref(slide, ref) for ref in refs]
    if not shapes:
        raise ValueError("shape_ids is required")
    align = str(params.get("align", "left"))
    left, top, width, height = _ppt_bounds(shapes, prs, bool(params.get("relative_to_slide")))
    for shape in shapes:
        if align == "left":
            shape.left = int(left)
        elif align == "center":
            shape.left = int(left + (width - shape.width) / 2)
        elif align == "right":
            shape.left = int(left + width - shape.width)
        elif align == "top":
            shape.top = int(top)
        elif align == "middle":
            shape.top = int(top + (height - shape.height) / 2)
        elif align == "bottom":
            shape.top = int(top + height - shape.height)
        else:
            raise ValueError(f"unsupported align: {align}")
    prs.save(path)
    return {"aligned": len(shapes), "align": align}


def ppt_distribute_shapes(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    refs = params.get("shape_ids") or params.get("shapes") or []
    shapes = [_ppt_shape_ref(slide, ref) for ref in refs]
    if len(shapes) < 3:
        raise ValueError("at least 3 shapes are required")
    direction = str(params.get("direction", "horizontal"))
    relative = bool(params.get("relative_to_slide"))
    if direction == "vertical":
        shapes.sort(key=lambda s: s.top)
        start = 0 if relative else shapes[0].top
        end = prs.slide_height if relative else shapes[-1].top + shapes[-1].height
        total = sum(s.height for s in shapes)
        gap = max(0, (end - start - total) / (len(shapes) - 1))
        cursor = start
        for shape in shapes:
            shape.top = int(cursor)
            cursor += shape.height + gap
    else:
        shapes.sort(key=lambda s: s.left)
        start = 0 if relative else shapes[0].left
        end = prs.slide_width if relative else shapes[-1].left + shapes[-1].width
        total = sum(s.width for s in shapes)
        gap = max(0, (end - start - total) / (len(shapes) - 1))
        cursor = start
        for shape in shapes:
            shape.left = int(cursor)
            cursor += shape.width + gap
    prs.save(path)
    return {"distributed": len(shapes), "direction": direction}


def ppt_set_background(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    target = prs.slide_masters[0] if params.get("master") else _ppt_slide(prs, params.get("slide_index", 1))
    if params.get("image_path"):
        raise ValueError("image background is not supported yet")
    color = params.get("color")
    if not color:
        raise ValueError("color is required")
    target.background.fill.solid()
    target.background.fill.fore_color.rgb = _rgb(color)
    prs.save(path)
    return {"scope": "master" if params.get("master") else "slide", "color": color}


def ppt_set_master_background(path: str, params: dict[str, Any]) -> dict[str, Any]:
    return ppt_set_background(path, {**params, "master": True})


def ppt_set_shape_order(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("shape", params.get("shape_id")))
    order = str(params.get("order", "front"))
    tree = shape._element.getparent()
    children = list(tree)
    index = children.index(shape._element)
    if order == "front":
        tree.remove(shape._element)
        tree.append(shape._element)
    elif order == "back":
        tree.remove(shape._element)
        tree.insert(2, shape._element)
    elif order == "forward":
        if index + 1 < len(children):
            tree.remove(shape._element)
            tree.insert(index + 1, shape._element)
    elif order == "backward":
        if index - 1 >= 2:
            tree.remove(shape._element)
            tree.insert(index - 1, shape._element)
    else:
        raise ValueError(f"unsupported order: {order}")
    prs.save(path)
    return {"shape_id": shape.shape_id, "order": order}


def ppt_set_paragraph_format(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
    from pptx.util import Pt

    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("shape", params.get("shape_id")))
    if not getattr(shape, "has_text_frame", False):
        raise ValueError("shape has no text frame")
    frame = shape.text_frame
    align_map = {"left": PP_ALIGN.LEFT, "center": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT, "justify": PP_ALIGN.JUSTIFY}
    anchor_map = {"top": MSO_ANCHOR.TOP, "middle": MSO_ANCHOR.MIDDLE, "bottom": MSO_ANCHOR.BOTTOM}
    paragraphs = list(frame.paragraphs)
    if params.get("paragraph") is not None:
        idx = int(params["paragraph"]) - 1
        if idx < 0 or idx >= len(paragraphs):
            raise IndexError(f"paragraph index out of range: {params['paragraph']}")
        paragraphs = [paragraphs[idx]]
    for paragraph in paragraphs:
        if params.get("line_spacing") is not None:
            paragraph.line_spacing = float(params["line_spacing"])
        if params.get("space_before") is not None:
            paragraph.space_before = Pt(float(params["space_before"]))
        if params.get("space_after") is not None:
            paragraph.space_after = Pt(float(params["space_after"]))
        if params.get("alignment"):
            paragraph.alignment = align_map[str(params["alignment"])]
    if params.get("vertical_anchor"):
        frame.vertical_anchor = anchor_map[str(params["vertical_anchor"])]
    if params.get("word_wrap") is not None:
        frame.word_wrap = bool(params["word_wrap"])
    if params.get("margin") is not None:
        value = Pt(float(params["margin"]))
        frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = value
    prs.save(path)
    return {"shape_id": shape.shape_id, "paragraphs": len(paragraphs)}


def _ppt_series(params: dict[str, Any]) -> list[tuple[str, list[Any]]]:
    data = params.get("series_data")
    if isinstance(data, dict):
        return [(str(k), list(v)) for k, v in data.items()]
    if isinstance(data, list):
        out = []
        for i, item in enumerate(data):
            if isinstance(item, dict):
                out.append((str(item.get("name", f"Series {i + 1}")), list(item.get("values") or [])))
        return out
    return []


def ppt_add_chart(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.chart.data import CategoryChartData, XyChartData
    from pptx.enum.chart import XL_CHART_TYPE
    from pptx.util import Pt

    chart_type = str(params.get("chart_type", "column")).lower()
    types = {
        "bar": XL_CHART_TYPE.BAR_CLUSTERED,
        "column": XL_CHART_TYPE.COLUMN_CLUSTERED,
        "line": XL_CHART_TYPE.LINE,
        "pie": XL_CHART_TYPE.PIE,
        "area": XL_CHART_TYPE.AREA,
        "doughnut": XL_CHART_TYPE.DOUGHNUT,
        "radar": XL_CHART_TYPE.RADAR,
    }
    categories = [str(v) for v in (params.get("categories") or [])]
    series = _ppt_series(params)
    if not series and params.get("series_data"):
        series = [(str(k), list(v)) for k, v in dict(params["series_data"]).items()]
    if chart_type == "scatter":
        chart_data = XyChartData()
        for name, values in series:
            s = chart_data.add_series(name)
            for i, y in enumerate(values):
                x = float(categories[i]) if i < len(categories) and str(categories[i]).replace(".", "", 1).lstrip("-").isdigit() else i + 1
                s.add_data_point(x, float(y))
        xl_type = XL_CHART_TYPE.XY_SCATTER
    else:
        chart_data = CategoryChartData()
        chart_data.categories = categories
        for name, values in series:
            chart_data.add_series(name, values)
        if chart_type not in types:
            raise ValueError(f"unsupported chart_type: {chart_type}")
        xl_type = types[chart_type]
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    frame = slide.shapes.add_chart(xl_type, Pt(float(params.get("left", 50))), Pt(float(params.get("top", 50))), Pt(float(params.get("width", 480))), Pt(float(params.get("height", 320))), chart_data)
    chart = frame.chart
    if params.get("title"):
        chart.has_title = True
        chart.chart_title.text_frame.text = str(params["title"])
    prs.save(path)
    return {"shape_id": frame.shape_id, "chart_type": chart_type}


def ppt_add_bullet_list(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from lxml import etree
    from pptx.oxml.ns import qn

    items = params.get("items") or []
    if not isinstance(items, list) or not items:
        raise ValueError("items must be a non-empty array")
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("placeholder", "content"))
    if not getattr(shape, "has_text_frame", False):
        raise ValueError("shape has no text frame")
    frame = shape.text_frame
    frame.clear()
    is_placeholder = bool(getattr(shape, "is_placeholder", False))
    for i, item in enumerate(items):
        if isinstance(item, dict):
            text = str(item.get("text", ""))
            level = max(1, int(item.get("level", 1)))
        else:
            text = str(item)
            level = 1
        paragraph = frame.paragraphs[0] if i == 0 else frame.add_paragraph()
        paragraph.text = text
        paragraph.level = level - 1
        if not is_placeholder:
            p_pr = paragraph._p.get_or_add_pPr()
            bullet = etree.SubElement(p_pr, qn("a:buChar"))
            bullet.set("char", "•")
    prs.save(path)
    return {"shape_id": shape.shape_id, "items": len(items)}


def ppt_add_hyperlink(path: str, params: dict[str, Any]) -> dict[str, Any]:
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("shape", params.get("shape_id")))
    if params.get("target_slide") is not None:
        shape.click_action.target_slide = _ppt_slide(prs, params["target_slide"])
        action = f"slide:{params['target_slide']}"
    elif params.get("url"):
        shape.click_action.hyperlink.address = str(params["url"])
        if params.get("tooltip"):
            try:
                shape.click_action.hyperlink.tooltip = str(params["tooltip"])
            except Exception:
                pass
        action = str(params["url"])
    else:
        raise ValueError("url or target_slide is required")
    prs.save(path)
    return {"shape_id": shape.shape_id, "action": action}


def ppt_list_sections(path: str, params: dict[str, Any]) -> dict[str, Any]:
    import zipfile
    from xml.etree import ElementTree

    with zipfile.ZipFile(path, "r") as archive:
        root = ElementTree.fromstring(archive.read("ppt/presentation.xml"))
    p_ns = "http://schemas.openxmlformats.org/presentationml/2006/main"
    p14_ns = "http://schemas.microsoft.com/office/powerpoint/2010/main"
    main_ids = [el.get("id") for el in root.findall(f".//{{{p_ns}}}sldIdLst/{{{p_ns}}}sldId")]
    index_of = {sid: i + 1 for i, sid in enumerate(main_ids)}
    sections = []
    for section in root.iter(f"{{{p14_ns}}}section"):
        ids = [el.get("id") for el in section.iter(f"{{{p14_ns}}}sldId")]
        sections.append({"name": section.get("name") or "", "slides": [index_of.get(i) for i in ids if i in index_of]})
    return {"sections": sections, "slides": len(main_ids)}


def ppt_set_transition(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from lxml import etree
    from pptx.oxml.ns import qn

    effect = str(params.get("effect", "fade")).lower()
    allowed = {"fade", "push", "wipe", "cover", "split", "zoom"}
    if effect not in allowed:
        raise ValueError(f"unsupported transition: {effect}")
    prs = _ppt_load(path)
    targets = [_ppt_slide(prs, params["slide_index"])] if params.get("slide_index") is not None else _ppt_slides(prs)
    for slide in targets:
        sld = slide._element
        for old in sld.findall(qn("p:transition")):
            sld.remove(old)
        transition = etree.Element(qn("p:transition"))
        if params.get("duration") is not None:
            seconds = float(params["duration"])
            transition.set("spd", "slow" if seconds >= 1 else "med" if seconds >= 0.5 else "fast")
        if params.get("advance_after") is not None:
            transition.set("advTm", str(int(float(params["advance_after"]) * 1000)))
        if params.get("advance_on_click") is False:
            transition.set("advClick", "0")
        etree.SubElement(transition, qn(f"p:{effect}"))
        children = list(sld)
        position = 1
        for i, child in enumerate(children):
            if child.tag == qn("p:clrMapOvr"):
                position = i + 1
        sld.insert(position, transition)
    prs.save(path)
    return {"slides": len(targets), "effect": effect}


def ppt_list_animations(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.oxml.ns import qn

    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    sld = slide._element
    transition = None
    node = sld.find(qn("p:transition"))
    if node is not None and len(node) > 0:
        transition = node[0].tag.split("}")[-1]
    effects = []
    timing = sld.find(qn("p:timing"))
    if timing is not None:
        for item in timing.iter():
            tag = item.tag.split("}")[-1]
            if tag not in ("animEffect", "anim", "animMotion", "animRot", "animScale", "set", "cmd"):
                continue
            targets = [t.get("spid") for t in item.iter(qn("p:spTgt"))]
            effects.append({"type": tag, "targets": targets, "filter": item.get("filter") or item.get("transition")})
    return {"transition": transition, "effects": effects}


def ppt_add_media(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.util import Pt

    media = _aux_path(path, params.get("media_path"))
    poster = _aux_path(path, params["poster_path"]) if params.get("poster_path") else None
    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    kwargs = {"poster_frame_image": poster} if poster else {}
    shape = slide.shapes.add_movie(media, Pt(float(params.get("left", 50))), Pt(float(params.get("top", 50))), Pt(float(params.get("width", 320))), Pt(float(params.get("height", 180))), **kwargs)
    prs.save(path)
    return {"shape_id": shape.shape_id, "media": media}


def ppt_apply_theme(path: str, params: dict[str, Any]) -> dict[str, Any]:
    import zipfile

    source = _aux_path(path, params.get("theme_name_or_path"))
    with zipfile.ZipFile(source, "r") as archive:
        names = [n for n in archive.namelist() if n.endswith("theme1.xml")]
        if not names:
            raise ValueError("theme file has no theme1.xml")
        data = archive.read(sorted(names)[0])
    member = _theme_member(path)
    _rewrite_zip_member(path, member, lambda _old: data)
    return {"applied": source, "themePart": member}


def ppt_format_chart(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from pptx.enum.chart import XL_LEGEND_POSITION

    prs = _ppt_load(path)
    slide = _ppt_slide(prs, params.get("slide_index", 1))
    shape = _ppt_shape_ref(slide, params.get("shape", params.get("shape_id")))
    if not getattr(shape, "has_chart", False):
        raise ValueError("shape is not a chart")
    chart = shape.chart
    if params.get("title") is not None:
        chart.has_title = True
        chart.chart_title.text_frame.text = str(params["title"])
    legend = params.get("legend")
    if legend is False:
        chart.has_legend = False
    elif legend is not None:
        chart.has_legend = True
        positions = {
            "bottom": XL_LEGEND_POSITION.BOTTOM,
            "top": XL_LEGEND_POSITION.TOP,
            "left": XL_LEGEND_POSITION.LEFT,
            "right": XL_LEGEND_POSITION.RIGHT,
        }
        chart.legend.position = positions.get(str(legend).lower(), XL_LEGEND_POSITION.BOTTOM)
        chart.legend.include_in_layout = False
    if params.get("data_labels"):
        plot = chart.plots[0]
        plot.has_data_labels = True
        plot.data_labels.show_value = True
    if params.get("gridlines") is not None:
        chart.value_axis.has_major_gridlines = bool(params["gridlines"])
    if params.get("value_axis_min") is not None:
        chart.value_axis.minimum_scale = float(params["value_axis_min"])
    if params.get("value_axis_max") is not None:
        chart.value_axis.maximum_scale = float(params["value_axis_max"])
    colors = params.get("series_colors")
    if isinstance(colors, list):
        for series, color in zip(chart.series, colors):
            series.format.fill.solid()
            series.format.fill.fore_color.rgb = _rgb(color)
    if params.get("text_color"):
        chart.font.color.rgb = _rgb(params["text_color"])
    prs.save(path)
    return {"shape_id": shape.shape_id, "series": len(chart.series)}


def _docx_load(path: str):
    _require_file(path)
    from docx import Document

    return Document(path)


def _docx_paragraph(doc, index: Any):
    idx = int(index) - 1
    paragraphs = doc.paragraphs
    if idx < 0 or idx >= len(paragraphs):
        raise IndexError(f"paragraph index out of range: {index}")
    return paragraphs[idx]


def _docx_style_name(paragraph) -> str:
    try:
        return paragraph.style.name or ""
    except Exception:
        return ""


def doc_get_document_info(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    core = doc.core_properties
    return {
        "paragraphs": len(doc.paragraphs),
        "tables": len(doc.tables),
        "sections": len(doc.sections),
        "title": core.title or "",
        "author": core.author or "",
        "path": path,
    }


def doc_get_full_text(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    return {"text": "\n".join(p.text for p in doc.paragraphs)}


def doc_get_outline(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    out = []
    for i, paragraph in enumerate(doc.paragraphs, 1):
        style = _docx_style_name(paragraph)
        if not style.lower().startswith("heading"):
            continue
        digits = "".join(ch for ch in style if ch.isdigit())
        out.append({"paragraph_index": i, "level": int(digits) if digits else 1, "text": paragraph.text})
    return {"outline": out}


def doc_get_paragraph(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    start = _int_param(params, "paragraph_index", 1)
    count = max(1, _int_param(params, "count", 1))
    out = []
    for i in range(start, start + count):
        paragraph = _docx_paragraph(doc, i)
        out.append(
            {
                "paragraph_index": i,
                "style": _docx_style_name(paragraph),
                "alignment": str(paragraph.alignment) if paragraph.alignment is not None else None,
                "text": paragraph.text,
            }
        )
    return {"paragraphs": out}


def doc_add_paragraph(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    style = params.get("style")
    paragraph = doc.add_paragraph(str(params.get("text", "")), style=str(style)) if style else doc.add_paragraph(str(params.get("text", "")))
    doc.save(path)
    return {"paragraph_index": len(doc.paragraphs), "style": _docx_style_name(paragraph)}


def doc_insert_paragraph(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    index = _int_param(params, "paragraph_index", 1)
    text = str(params.get("text", ""))
    style = params.get("style")
    if index > len(doc.paragraphs):
        paragraph = doc.add_paragraph(text, style=str(style)) if style else doc.add_paragraph(text)
        inserted = len(doc.paragraphs)
    else:
        target = _docx_paragraph(doc, index)
        paragraph = target.insert_paragraph_before(text, style=str(style)) if style else target.insert_paragraph_before(text)
        inserted = index
    doc.save(path)
    return {"paragraph_index": inserted, "style": _docx_style_name(paragraph)}


def doc_delete_paragraph(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    index = _int_param(params, "paragraph_index", 1)
    count = max(1, _int_param(params, "count", 1))
    deleted = 0
    for _ in range(count):
        if index > len(doc.paragraphs):
            break
        paragraph = _docx_paragraph(doc, index)
        element = paragraph._element
        element.getparent().remove(element)
        deleted += 1
    doc.save(path)
    return {"deleted": deleted, "paragraphs": len(doc.paragraphs)}


def _replace_in_paragraph(paragraph, old: str, new: str, match_case: bool) -> int:
    text = paragraph.text
    hit = old in text if match_case else old.lower() in text.lower()
    if not hit:
        return 0
    replaced = False
    for run in paragraph.runs:
        source = run.text
        if match_case and old in source:
            run.text = source.replace(old, new)
            replaced = True
        elif not match_case and old.lower() in source.lower():
            run.text = _ireplace(source, old, new)
            replaced = True
    if not replaced:
        paragraph.text = text.replace(old, new) if match_case else _ireplace(text, old, new)
    return 1


def doc_find_replace(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    old = str(params.get("old_text", ""))
    new = str(params.get("new_text", ""))
    if not old:
        raise ValueError("old_text is required")
    match_case = bool(params.get("match_case", False))
    changed = 0
    for paragraph in doc.paragraphs:
        changed += _replace_in_paragraph(paragraph, old, new, match_case)
    for table in doc.tables:
        for row in table.rows:
            for cell in row.cells:
                for paragraph in cell.paragraphs:
                    changed += _replace_in_paragraph(paragraph, old, new, match_case)
    for section in doc.sections:
        for container in (section.header, section.footer):
            for paragraph in container.paragraphs:
                changed += _replace_in_paragraph(paragraph, old, new, match_case)
    doc.save(path)
    return {"replaced": changed}


def doc_apply_style(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    paragraph = _docx_paragraph(doc, params.get("paragraph_index", 1))
    paragraph.style = str(params.get("style_name", params.get("style", "Normal")))
    doc.save(path)
    return {"paragraph_index": params.get("paragraph_index", 1), "style": _docx_style_name(paragraph)}


def doc_add_heading(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    level = max(1, min(9, _int_param(params, "level", 1)))
    paragraph = doc.add_heading(str(params.get("text", "")), level)
    doc.save(path)
    return {"paragraph_index": len(doc.paragraphs), "style": _docx_style_name(paragraph)}


def doc_create_document(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx import Document

    template = params.get("template")
    doc = Document(_aux_path(path, template)) if template else Document()
    _ensure_parent(path)
    doc.save(path)
    return {"path": path, "paragraphs": len(doc.paragraphs)}


def _docx_add_field(paragraph, instruction: str, placeholder: str = "1") -> None:
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    run = paragraph.add_run()
    element = run._r
    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    instruction_el = OxmlElement("w:instrText")
    instruction_el.set(qn("xml:space"), "preserve")
    instruction_el.text = instruction
    separate = OxmlElement("w:fldChar")
    separate.set(qn("w:fldCharType"), "separate")
    text = OxmlElement("w:t")
    text.text = placeholder
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    for item in (begin, instruction_el, separate, text, end):
        element.append(item)


def _docx_add_hyperlink(paragraph, url: str, text: str) -> None:
    from docx.opc.constants import RELATIONSHIP_TYPE as RT
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    rel_id = paragraph.part.relate_to(url, RT.HYPERLINK, is_external=True)
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), rel_id)
    run = OxmlElement("w:r")
    text_el = OxmlElement("w:t")
    text_el.text = text
    run.append(text_el)
    hyperlink.append(run)
    paragraph._p.append(hyperlink)


def _docx_shade_cell(cell, color: str) -> None:
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    tc_pr = cell._tc.get_or_add_tcPr()
    shading = OxmlElement("w:shd")
    shading.set(qn("w:val"), "clear")
    shading.set(qn("w:fill"), color.lstrip("#").upper())
    tc_pr.append(shading)


DOCX_TABLE_STYLES = {
    "normal": "Table Grid",
    "light_shading": "Light Shading Accent 1",
    "light_list": "Light List Accent 1",
    "light_grid": "Light Grid Accent 1",
    "medium_shading1": "Medium Shading 1 Accent 1",
    "medium_grid1": "Medium Grid 1 Accent 1",
    "medium_grid2": "Medium Grid 2 Accent 1",
    "medium_grid3": "Medium Grid 3 Accent 1",
    "dark_list": "Dark List Accent 1",
    "colorful_shading": "Colorful Shading Accent 1",
    "colorful_list": "Colorful List Accent 1",
    "colorful_grid": "Colorful Grid Accent 1",
}


def doc_insert_image(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.shared import Pt

    doc = _docx_load(path)
    image = _aux_path(path, params.get("image_path"))
    kwargs = {}
    if params.get("width") is not None:
        kwargs["width"] = Pt(float(params["width"]))
    if params.get("height") is not None:
        kwargs["height"] = Pt(float(params["height"]))
    doc.add_picture(image, **kwargs)
    doc.save(path)
    return {"image": image, "paragraphs": len(doc.paragraphs)}


def doc_insert_table(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    data = params.get("data") or []
    rows = int(params.get("rows") or len(data) or 1)
    cols = int(params.get("cols") or (max(len(r) for r in data if isinstance(r, list)) if data else 1))
    table = doc.add_table(rows=rows, cols=cols)
    style = params.get("style")
    if style:
        try:
            table.style = DOCX_TABLE_STYLES.get(str(style), str(style))
        except Exception:
            pass
    for r, row in enumerate(data):
        if r >= rows or not isinstance(row, list):
            continue
        for c, value in enumerate(row):
            if c < cols:
                table.cell(r, c).text = "" if value is None else str(value)
    position = params.get("position")
    if position is not None:
        index = int(position) - 1
        paragraphs = doc.paragraphs
        if 0 <= index < len(paragraphs):
            paragraphs[index]._p.addprevious(table._tbl)
    doc.save(path)
    return {"rows": rows, "cols": cols, "tables": len(doc.tables)}


def doc_format_table(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.shared import Pt
    from docx.table import Table

    doc = _docx_load(path)
    index = int(params.get("table_index", 1)) - 1
    if index < 0 or index >= len(doc.tables):
        raise IndexError(f"table index out of range: {index + 1}")
    table: Table = doc.tables[index]
    style = params.get("style")
    if style:
        table.style = DOCX_TABLE_STYLES.get(str(style), str(style))
    if params.get("autofit") is not None:
        table.autofit = bool(params["autofit"])
    if params.get("header_bold", True):
        for cell in table.rows[0].cells:
            for paragraph in cell.paragraphs:
                for run in paragraph.runs:
                    run.font.bold = True
    if params.get("header_fill"):
        for cell in table.rows[0].cells:
            _docx_shade_cell(cell, str(params["header_fill"]))
    widths = params.get("column_widths")
    if isinstance(widths, list):
        for row in table.rows:
            for col, width in enumerate(widths):
                if col < len(row.cells):
                    row.cells[col].width = Pt(float(width))
    doc.save(path)
    return {"table_index": index + 1, "rows": len(table.rows), "cols": len(table.columns)}


def doc_insert_header(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    index = int(params.get("section", 1)) - 1
    if index < 0 or index >= len(doc.sections):
        raise IndexError(f"section index out of range: {index + 1}")
    doc.sections[index].header.paragraphs[0].text = str(params.get("text", ""))
    doc.save(path)
    return {"section": index + 1, "header": doc.sections[index].header.paragraphs[0].text}


def doc_insert_footer(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    index = int(params.get("section", 1)) - 1
    if index < 0 or index >= len(doc.sections):
        raise IndexError(f"section index out of range: {index + 1}")
    doc.sections[index].footer.paragraphs[0].text = str(params.get("text", ""))
    doc.save(path)
    return {"section": index + 1, "footer": doc.sections[index].footer.paragraphs[0].text}


def doc_insert_page_break(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.enum.text import WD_BREAK

    doc = _docx_load(path)
    doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
    doc.save(path)
    return {"paragraphs": len(doc.paragraphs)}


def _docx_add_list(path: str, params: dict[str, Any], kind: str) -> dict[str, Any]:
    doc = _docx_load(path)
    items = params.get("items") or []
    if not isinstance(items, list) or not items:
        raise ValueError("items must be a non-empty array")
    added = 0
    for item in items:
        if isinstance(item, dict):
            text = str(item.get("text", ""))
            level = int(item.get("level", 1))
        else:
            text = str(item)
            level = 1
        style = f"List {kind}" + (f" {level}" if level > 1 else "")
        try:
            doc.add_paragraph(text, style=style)
        except KeyError:
            doc.add_paragraph(text, style=f"List {kind}")
        added += 1
    doc.save(path)
    return {"added": added}


def doc_add_bullet_list(path: str, params: dict[str, Any]) -> dict[str, Any]:
    return _docx_add_list(path, params, "Bullet")


def doc_add_numbered_list(path: str, params: dict[str, Any]) -> dict[str, Any]:
    return _docx_add_list(path, params, "Number")


def doc_set_paragraph_alignment(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.enum.text import WD_ALIGN_PARAGRAPH

    doc = _docx_load(path)
    paragraph = _docx_paragraph(doc, params.get("paragraph_index", 1))
    mapping = {
        "left": WD_ALIGN_PARAGRAPH.LEFT,
        "center": WD_ALIGN_PARAGRAPH.CENTER,
        "right": WD_ALIGN_PARAGRAPH.RIGHT,
        "justify": WD_ALIGN_PARAGRAPH.JUSTIFY,
    }
    align = str(params.get("alignment", "left")).lower()
    if align not in mapping:
        raise ValueError(f"unsupported alignment: {align}")
    paragraph.alignment = mapping[align]
    doc.save(path)
    return {"paragraph_index": params.get("paragraph_index", 1), "alignment": align}


def doc_set_text_style(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.shared import Pt

    doc = _docx_load(path)
    paragraph = _docx_paragraph(doc, params.get("paragraph_index", 1))
    for run in paragraph.runs:
        if params.get("font_size") is not None:
            run.font.size = Pt(float(params["font_size"]))
        if params.get("bold") is not None:
            run.font.bold = bool(params["bold"])
        if params.get("italic") is not None:
            run.font.italic = bool(params["italic"])
        if params.get("underline") is not None:
            run.font.underline = bool(params["underline"])
        if params.get("font_name"):
            run.font.name = str(params["font_name"])
        if params.get("color"):
            text = str(params["color"]).lstrip("#")
            from docx.shared import RGBColor
            run.font.color.rgb = RGBColor(int(text[0:2], 16), int(text[2:4], 16), int(text[4:6], 16))
    doc.save(path)
    return {"paragraph_index": params.get("paragraph_index", 1), "runs": len(paragraph.runs)}


def doc_set_page_margins(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.shared import Cm, Inches, Mm, Pt

    doc = _docx_load(path)
    unit = str(params.get("unit", "cm")).lower()
    unit_fn = {"cm": Cm, "mm": Mm, "in": Inches, "pt": Pt}.get(unit)
    if unit_fn is None:
        raise ValueError(f"unsupported unit: {unit}")
    for section in doc.sections:
        section.top_margin = unit_fn(float(params.get("top", 2.54)))
        section.bottom_margin = unit_fn(float(params.get("bottom", 2.54)))
        section.left_margin = unit_fn(float(params.get("left", 3.17)))
        section.right_margin = unit_fn(float(params.get("right", 3.17)))
    doc.save(path)
    return {"sections": len(doc.sections), "unit": unit}


def doc_set_default_font(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.oxml.ns import qn
    from docx.shared import Pt

    doc = _docx_load(path)
    style = doc.styles["Normal"]
    if params.get("name"):
        style.font.name = str(params["name"])
        rpr = style.element.get_or_add_rPr()
        rfonts = rpr.find(qn("w:rFonts"))
        if rfonts is None:
            from docx.oxml import OxmlElement
            rfonts = OxmlElement("w:rFonts")
            rpr.append(rfonts)
        rfonts.set(qn("w:eastAsia"), str(params["name"]))
    if params.get("size") is not None:
        style.font.size = Pt(float(params["size"]))
    doc.save(path)
    return {"name": style.font.name, "size": style.font.size.pt if style.font.size else None}


def doc_add_hyperlink(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    url = str(params.get("url", ""))
    if not url:
        raise ValueError("url is required")
    paragraph = doc.paragraphs[-1] if doc.paragraphs else doc.add_paragraph()
    _docx_add_hyperlink(paragraph, url, str(params.get("text") or url))
    doc.save(path)
    return {"url": url, "paragraph_index": len(doc.paragraphs)}


def doc_add_page_numbers(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.enum.text import WD_ALIGN_PARAGRAPH

    doc = _docx_load(path)
    alignment = {
        "left": WD_ALIGN_PARAGRAPH.LEFT,
        "center": WD_ALIGN_PARAGRAPH.CENTER,
        "right": WD_ALIGN_PARAGRAPH.RIGHT,
    }.get(str(params.get("alignment", "center")), WD_ALIGN_PARAGRAPH.CENTER)
    for index, section in enumerate(doc.sections, 1):
        if params.get("first_page") and index == 1:
            section.different_first_page_header_footer = True
            paragraph = section.first_page_footer.paragraphs[0]
        else:
            paragraph = section.footer.paragraphs[0]
        paragraph.alignment = alignment
        paragraph.text = ""
        _docx_add_field(paragraph, "PAGE", "1")
    doc.save(path)
    return {"sections": len(doc.sections)}


def doc_update_fields(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    doc = _docx_load(path)
    settings = doc.settings.element
    existing = settings.find(qn("w:updateFields"))
    if existing is None:
        existing = OxmlElement("w:updateFields")
        settings.append(existing)
    existing.set(qn("w:val"), "true")
    doc.save(path)
    return {"updateFields": True}


def doc_insert_table_of_contents(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    levels = int(params.get("levels", 3))
    paragraph = doc.add_paragraph()
    _docx_add_field(paragraph, f'TOC \\o "1-{levels}" \\h \\z \\u', "목차")
    doc.save(path)
    return {"paragraph_index": len(doc.paragraphs), "levels": levels}


def doc_insert_table_of_figures(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    label = str(params.get("label", "Figure"))
    paragraph = doc.add_paragraph()
    _docx_add_field(paragraph, f'TOC \\h \\z \\c "{label}"', f"{label} 목록")
    doc.save(path)
    return {"paragraph_index": len(doc.paragraphs), "label": label}


def doc_add_caption(path: str, params: dict[str, Any]) -> dict[str, Any]:
    doc = _docx_load(path)
    index = int(params.get("paragraph_index", 1))
    label = str(params.get("label", "Figure"))
    text = str(params.get("text", ""))
    target = _docx_paragraph(doc, index) if index <= len(doc.paragraphs) else doc.add_paragraph()
    paragraph = target.insert_paragraph_before(f"{label} ", style="Caption") if index <= len(doc.paragraphs) else target
    _docx_add_field(paragraph, f"SEQ {label} \\* ARABIC", "1")
    paragraph.add_run(f" {text}")
    doc.save(path)
    return {"label": label, "text": text}


def doc_insert_section_break(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.enum.section import WD_SECTION

    doc = _docx_load(path)
    kind = str(params.get("break_type", "next_page")).lower()
    mapping = {
        "next_page": WD_SECTION.NEW_PAGE,
        "continuous": WD_SECTION.CONTINUOUS,
        "even_page": WD_SECTION.EVEN_PAGE,
        "odd_page": WD_SECTION.ODD_PAGE,
    }
    if kind not in mapping:
        raise ValueError(f"unsupported break_type: {kind}")
    doc.add_section(mapping[kind])
    doc.save(path)
    return {"sections": len(doc.sections), "break_type": kind}


def doc_set_columns(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    doc = _docx_load(path)
    count = int(params.get("count", 1))
    if count < 1:
        raise ValueError("count must be >= 1")
    section_index = int(params.get("section", 1)) - 1
    if section_index < 0 or section_index >= len(doc.sections):
        raise IndexError(f"section index out of range: {section_index + 1}")
    sect_pr = doc.sections[section_index]._sectPr
    cols = sect_pr.find(qn("w:cols"))
    if cols is None:
        cols = OxmlElement("w:cols")
        sect_pr.append(cols)
    cols.set(qn("w:num"), str(count))
    if params.get("spacing") is not None:
        cols.set(qn("w:space"), str(int(float(params["spacing"]) * 20)))
    doc.save(path)
    return {"section": section_index + 1, "columns": count}


def doc_set_page_setup(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.enum.section import WD_ORIENT
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt

    doc = _docx_load(path)
    section_index = int(params.get("section", 1)) - 1
    if section_index < 0 or section_index >= len(doc.sections):
        raise IndexError(f"section index out of range: {section_index + 1}")
    section = doc.sections[section_index]
    if params.get("orientation"):
        orientation = str(params["orientation"]).lower()
        if orientation == "landscape":
            section.orientation = WD_ORIENT.LANDSCAPE
            section.page_width, section.page_height = section.page_height, section.page_width
        elif orientation == "portrait":
            section.orientation = WD_ORIENT.PORTRAIT
    if params.get("gutter") is not None:
        section.gutter = Pt(float(params["gutter"]))
    if params.get("mirror_margins"):
        settings = doc.settings.element
        if settings.find(qn("w:mirrorMargins")) is None:
            settings.append(OxmlElement("w:mirrorMargins"))
    doc.save(path)
    return {"section": section_index + 1}


def doc_set_paragraph_format(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.shared import Pt

    doc = _docx_load(path)
    paragraph = _docx_paragraph(doc, params.get("paragraph_index", 1))
    fmt = paragraph.paragraph_format
    if params.get("line_spacing") is not None:
        fmt.line_spacing = float(params["line_spacing"])
    if params.get("space_before") is not None:
        fmt.space_before = Pt(float(params["space_before"]))
    if params.get("space_after") is not None:
        fmt.space_after = Pt(float(params["space_after"]))
    if params.get("first_line_indent") is not None:
        fmt.first_line_indent = Pt(float(params["first_line_indent"]))
    if params.get("left_indent") is not None:
        fmt.left_indent = Pt(float(params["left_indent"]))
    if params.get("right_indent") is not None:
        fmt.right_indent = Pt(float(params["right_indent"]))
    if params.get("keep_with_next") is not None:
        fmt.keep_with_next = bool(params["keep_with_next"])
    if params.get("page_break_before") is not None:
        fmt.page_break_before = bool(params["page_break_before"])
    if params.get("widow_control") is not None:
        fmt.widow_control = bool(params["widow_control"])
    if params.get("alignment"):
        mapping = {
            "left": WD_ALIGN_PARAGRAPH.LEFT,
            "center": WD_ALIGN_PARAGRAPH.CENTER,
            "right": WD_ALIGN_PARAGRAPH.RIGHT,
            "justify": WD_ALIGN_PARAGRAPH.JUSTIFY,
        }
        align = str(params["alignment"]).lower()
        if align not in mapping:
            raise ValueError(f"unsupported alignment: {align}")
        paragraph.alignment = mapping[align]
    doc.save(path)
    return {"paragraph_index": params.get("paragraph_index", 1)}


def _xl_load(path: str, data_only: bool = False):
    _require_file(path)
    from openpyxl import load_workbook

    return load_workbook(path, data_only=data_only)


def _xl_sheet(workbook, name: Any = None):
    if name:
        return workbook[str(name)]
    return workbook.active


def _jsonable(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    return str(value)


def _cell_value(value: Any) -> Any:
    if isinstance(value, (list, dict)):
        return json.dumps(value, ensure_ascii=False)
    return value


def xl_get_workbook_info(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    return {
        "sheets": [
            {"name": sheet.title, "max_row": sheet.max_row, "max_column": sheet.max_column}
            for sheet in workbook.worksheets
        ],
        "active": workbook.active.title,
        "path": path,
    }


def xl_get_used_range(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    limit = max(1, _int_param(params, "max_cells", 5000))
    values = []
    count = 0
    truncated = False
    for row in sheet.iter_rows(values_only=True):
        if count >= limit:
            truncated = True
            break
        values.append([_jsonable(v) for v in row])
        count += len(row)
    return {"sheet": sheet.title, "range": sheet.dimensions, "values": values, "truncated": truncated}


def xl_get_range_values(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    cell_range = sheet[str(params.get("range_ref", "A1"))]
    if not isinstance(cell_range, tuple):
        values = [[_jsonable(cell_range.value)]]
    else:
        values = [[_jsonable(cell.value) for cell in row] for row in cell_range]
    return {"sheet": sheet.title, "range": str(params.get("range_ref", "A1")), "values": values}


def xl_get_cell_formula(path: str, params: dict[str, Any]) -> dict[str, Any]:
    formulas = _xl_load(path, data_only=False)
    values = _xl_load(path, data_only=True)
    sheet_name = params.get("sheet")
    formula_sheet = _xl_sheet(formulas, sheet_name)
    value_sheet = _xl_sheet(values, sheet_name)
    range_ref = str(params.get("range_ref", "A1"))
    target = formula_sheet[range_ref]
    rows = target if isinstance(target, tuple) else ((target,),)
    out = []
    for row in rows:
        cells = row if isinstance(row, tuple) else (row,)
        line = []
        for cell in cells:
            line.append({"cell": cell.coordinate, "formula": cell.value, "value": _jsonable(value_sheet[cell.coordinate].value)})
        out.append(line)
    return {"sheet": formula_sheet.title, "range": range_ref, "cells": out}


def xl_set_cell(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    sheet[str(params.get("cell_ref", "A1"))] = _cell_value(params.get("value"))
    workbook.save(path)
    return {"sheet": sheet.title, "cell": params.get("cell_ref", "A1")}


def xl_set_range(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.utils.cell import coordinate_from_string, column_index_from_string

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    start = str(params.get("start_cell", "A1"))
    values = params.get("values_2d", params.get("values", []))
    if not isinstance(values, list):
        raise ValueError("values_2d must be a 2D array")
    col_letter, row = coordinate_from_string(start)
    col = column_index_from_string(col_letter)
    for r_offset, row_values in enumerate(values):
        if not isinstance(row_values, list):
            raise ValueError("values_2d must be a 2D array")
        for c_offset, value in enumerate(row_values):
            sheet.cell(row=row + r_offset, column=col + c_offset, value=_cell_value(value))
    workbook.save(path)
    return {"sheet": sheet.title, "start": start, "rows": len(values)}


def xl_set_formula(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    sheet[str(params.get("cell_ref", "A1"))] = str(params.get("formula", ""))
    workbook.save(path)
    return {"sheet": sheet.title, "cell": params.get("cell_ref", "A1")}


def xl_add_sheet(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    name = str(params.get("name", "Sheet"))
    if name in workbook.sheetnames:
        raise ValueError(f"sheet already exists: {name}")
    index = params.get("index")
    workbook.create_sheet(title=name, index=int(index) if index is not None else None)
    workbook.save(path)
    return {"sheets": workbook.sheetnames}


def xl_delete_sheet(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    name = str(params.get("name", ""))
    if name not in workbook.sheetnames:
        raise ValueError(f"no such sheet: {name}")
    if len(workbook.sheetnames) <= 1:
        raise ValueError("cannot delete the last sheet")
    workbook.remove(workbook[name])
    workbook.save(path)
    return {"sheets": workbook.sheetnames}


def xl_rename_sheet(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    old = str(params.get("old_name", ""))
    new = str(params.get("new_name", ""))
    if old not in workbook.sheetnames:
        raise ValueError(f"no such sheet: {old}")
    if not new:
        raise ValueError("new_name is required")
    workbook[old].title = new
    workbook.save(path)
    return {"sheets": workbook.sheetnames}


def xl_clear_range(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    target = sheet[str(params.get("range_ref", "A1"))]
    cells = [target] if not isinstance(target, tuple) else [cell for row in target for cell in row]
    for cell in cells:
        cell.value = None
    workbook.save(path)
    return {"sheet": sheet.title, "cleared": len(cells)}


def xl_freeze_panes(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    sheet.freeze_panes = str(params.get("cell_ref", "A2"))
    workbook.save(path)
    return {"sheet": sheet.title, "freeze_panes": sheet.freeze_panes}


def xl_set_column_width(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.utils import get_column_letter

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    raw_col = params.get("column", 1)
    col = raw_col if isinstance(raw_col, str) and raw_col.isalpha() else get_column_letter(int(raw_col))
    width = params.get("width", "auto")
    if width == "auto":
        longest = 0
        for cell in sheet[col]:
            if cell.value is not None:
                longest = max(longest, len(str(cell.value)))
        width = min(80, max(8, longest + 2))
    sheet.column_dimensions[col].width = float(width)
    workbook.save(path)
    return {"sheet": sheet.title, "column": col, "width": float(width)}


def xl_create_workbook(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl import Workbook

    workbook = Workbook()
    sheet_name = params.get("sheet_name")
    if sheet_name:
        workbook.active.title = str(sheet_name)
    _ensure_parent(path)
    workbook.save(path)
    return {"path": path, "sheets": workbook.sheetnames}


def xl_insert_rows(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    start = _int_param(params, "start_row", 1)
    count = max(1, _int_param(params, "count", 1))
    sheet.insert_rows(start, count)
    workbook.save(path)
    return {"sheet": sheet.title, "start_row": start, "count": count}


def xl_delete_rows(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    start = _int_param(params, "start_row", 1)
    count = max(1, _int_param(params, "count", 1))
    sheet.delete_rows(start, count)
    workbook.save(path)
    return {"sheet": sheet.title, "start_row": start, "count": count}


def _column_index(value: Any) -> int:
    from openpyxl.utils import column_index_from_string

    if isinstance(value, int):
        return value
    text = str(value).strip()
    if text.isdigit():
        return int(text)
    return column_index_from_string(text.upper())


def xl_insert_columns(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    start = _column_index(params.get("start_col", 1))
    count = max(1, _int_param(params, "count", 1))
    sheet.insert_cols(start, count)
    workbook.save(path)
    return {"sheet": sheet.title, "start_col": start, "count": count}


def xl_delete_columns(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    start = _column_index(params.get("start_col", 1))
    count = max(1, _int_param(params, "count", 1))
    sheet.delete_cols(start, count)
    workbook.save(path)
    return {"sheet": sheet.title, "start_col": start, "count": count}


def xl_merge_cells(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.styles import Alignment

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    range_ref = str(params.get("range_ref", "A1:B1"))
    sheet.merge_cells(range_ref)
    if params.get("center", True):
        for row in sheet[range_ref]:
            for cell in row:
                cell.alignment = Alignment(horizontal="center", vertical="center")
    workbook.save(path)
    return {"sheet": sheet.title, "range": range_ref}


def xl_set_row_height(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    row = _int_param(params, "row", 1)
    height = params.get("height", "auto")
    sheet.row_dimensions[row].height = None if height == "auto" else float(height)
    workbook.save(path)
    return {"sheet": sheet.title, "row": row, "height": sheet.row_dimensions[row].height}


def xl_set_autofilter(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    if params.get("enable", True):
        sheet.auto_filter.ref = str(params.get("range_ref") or sheet.dimensions)
    else:
        sheet.auto_filter.ref = None
    workbook.save(path)
    return {"sheet": sheet.title, "ref": sheet.auto_filter.ref}


def _xl_rgb(value: Any) -> str:
    text = str(value).lstrip("#").upper()
    if len(text) == 6:
        return "FF" + text
    return text


def xl_set_cell_format(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.styles import Alignment, Font, PatternFill

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    target = sheet[str(params.get("range_ref", "A1"))]
    cells = [target] if not isinstance(target, tuple) else [cell for row in target for cell in row]
    for cell in cells:
        if params.get("bold") is not None or params.get("italic") is not None or params.get("font_size") is not None or params.get("font_color"):
            cell.font = Font(
                bold=bool(params["bold"]) if params.get("bold") is not None else cell.font.bold,
                italic=bool(params["italic"]) if params.get("italic") is not None else cell.font.italic,
                size=float(params["font_size"]) if params.get("font_size") is not None else cell.font.size,
                color=_xl_rgb(params["font_color"]) if params.get("font_color") else cell.font.color,
            )
        if params.get("fill_color"):
            cell.fill = PatternFill(start_color=_xl_rgb(params["fill_color"]), end_color=_xl_rgb(params["fill_color"]), fill_type="solid")
        if params.get("number_format"):
            cell.number_format = str(params["number_format"])
        if params.get("align") or params.get("wrap_text") is not None:
            cell.alignment = Alignment(
                horizontal=str(params["align"]) if params.get("align") else cell.alignment.horizontal,
                wrap_text=bool(params["wrap_text"]) if params.get("wrap_text") is not None else cell.alignment.wrap_text,
            )
    workbook.save(path)
    return {"sheet": sheet.title, "cells": len(cells)}


def xl_sort_range(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.utils import get_column_letter
    from openpyxl.utils.cell import range_boundaries

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    range_ref = str(params.get("range_ref", sheet.dimensions))
    min_col, min_row, max_col, max_row = range_boundaries(range_ref)
    sort_by = params.get("sort_by", min_col)
    if isinstance(sort_by, str) and len(sort_by) <= 3 and sort_by[0].isalpha():
        key_col = _column_index("".join(ch for ch in sort_by if ch.isalpha()))
    else:
        key_col = min_col + int(sort_by) - 1
    has_headers = bool(params.get("has_headers", False))
    rows = list(sheet.iter_rows(min_row=min_row, max_row=max_row, min_col=min_col, max_col=max_col, values_only=True))
    start = 1 if has_headers else 0
    header = rows[:1] if has_headers else []
    data = rows[start:]
    reverse = str(params.get("order", "ascending")).lower().startswith("desc")
    offset = key_col - min_col
    data.sort(key=lambda row: (row[offset] is None, row[offset]), reverse=reverse)
    for r, row in enumerate(header + data, min_row):
        for c, value in enumerate(row, min_col):
            sheet.cell(row=r, column=c, value=value)
    workbook.save(path)
    return {"sheet": sheet.title, "range": range_ref, "rows": len(data), "key_column": get_column_letter(key_col)}


def xl_copy_range(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.utils.cell import coordinate_from_string, range_boundaries

    workbook = _xl_load(path)
    source_sheet = _xl_sheet(workbook, params.get("sheet"))
    target_sheet = _xl_sheet(workbook, params.get("target_sheet")) if params.get("target_sheet") else source_sheet
    range_ref = str(params.get("range_ref", "A1"))
    min_col, min_row, max_col, max_row = range_boundaries(range_ref)
    target_col_letter, target_row = coordinate_from_string(str(params.get("target_cell", "A1")))
    target_col = _column_index(target_col_letter)
    copied = 0
    for r in range(min_row, max_row + 1):
        for c in range(min_col, max_col + 1):
            source = source_sheet.cell(row=r, column=c)
            target = target_sheet.cell(row=target_row + (r - min_row), column=target_col + (c - min_col))
            target.value = source.value
            target._style = source._style
            copied += 1
    workbook.save(path)
    return {"copied": copied, "target_sheet": target_sheet.title, "target_cell": params.get("target_cell", "A1")}


def xl_create_table(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.worksheet.table import Table, TableStyleInfo

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    range_ref = str(params.get("range_ref", sheet.dimensions))
    name = str(params.get("table_name", "Table1"))
    table = Table(displayName=name, ref=range_ref)
    style = str(params.get("style", "TableStyleMedium9"))
    table.tableStyleInfo = TableStyleInfo(name=style, showRowStripes=True)
    sheet.add_table(table)
    workbook.save(path)
    return {"sheet": sheet.title, "table": name, "range": range_ref}


def xl_find_replace(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheets = [workbook[str(params["sheet"])]] if params.get("sheet") else workbook.worksheets
    old = str(params.get("old_text", ""))
    new = str(params.get("new_text", ""))
    if not old:
        raise ValueError("old_text is required")
    match_case = bool(params.get("match_case", False))
    whole = bool(params.get("whole_cell", False))
    replaced = 0
    for sheet in sheets:
        if params.get("range_ref"):
            target = sheet[str(params["range_ref"])]
            rows = target if isinstance(target, tuple) else ((target,),)
        else:
            rows = sheet.iter_rows()
        for row in rows:
            cells = row if isinstance(row, tuple) else (row,)
            for cell in cells:
                if not isinstance(cell.value, str):
                    continue
                text = cell.value
                hay = text if match_case else text.lower()
                needle = old if match_case else old.lower()
                if whole:
                    if hay == needle:
                        cell.value = new
                        replaced += 1
                elif needle in hay:
                    cell.value = text.replace(old, new) if match_case else _ireplace(text, old, new)
                    replaced += 1
    workbook.save(path)
    return {"replaced": replaced}


def xl_add_chart(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.chart import AreaChart, BarChart, DoughnutChart, LineChart, PieChart, RadarChart, Reference, ScatterChart
    from openpyxl.chart.label import DataLabelList

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    chart_type = str(params.get("chart_type", "column")).lower()
    if chart_type in ("bar", "column"):
        chart = BarChart()
        chart.type = "bar" if chart_type == "bar" else "col"
    elif chart_type == "line":
        chart = LineChart()
    elif chart_type == "pie":
        chart = PieChart()
    elif chart_type == "area":
        chart = AreaChart()
    elif chart_type == "scatter":
        chart = ScatterChart()
    elif chart_type == "doughnut":
        chart = DoughnutChart()
    elif chart_type == "radar":
        chart = RadarChart()
    else:
        raise ValueError(f"unsupported chart_type: {chart_type}")
    data = Reference(sheet, range_string=f"{sheet.title}!{params.get('data_range', sheet.dimensions)}")
    chart.add_data(data, titles_from_data=bool(params.get("titles_from_data", True)))
    if params.get("title"):
        chart.title = str(params["title"])
    anchor = str(params.get("anchor", params.get("left", "E2")))
    if isinstance(params.get("left"), (int, float)) and isinstance(params.get("top"), (int, float)):
        anchor = None
    if anchor is not None:
        sheet.add_chart(chart, anchor)
    else:
        from openpyxl.drawing.spreadsheet_drawing import OneCellAnchor, AnchorMarker
        marker = AnchorMarker(col=int(params.get("left", 0)), colOff=0, row=int(params.get("top", 0)), rowOff=0)
        chart.anchor = OneCellAnchor(_from=marker)
        sheet.add_chart(chart)
    chart.width = float(params.get("width", chart.width or 15))
    chart.height = float(params.get("height", chart.height or 7.5))
    if params.get("data_labels"):
        chart.dataLabels = DataLabelList()
        chart.dataLabels.showVal = True
    workbook.save(path)
    return {"sheet": sheet.title, "chart_type": chart_type}


def xl_add_data_validation(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.worksheet.datavalidation import DataValidation

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    vtype = str(params.get("validation_type", "list"))
    values = params.get("values")
    formula = params.get("formula")
    if values is not None and vtype == "list":
        if isinstance(values, list):
            formula = '"' + ",".join(str(v) for v in values) + '"'
        else:
            formula = str(values)
    dv = DataValidation(
        type=vtype,
        operator=str(params.get("operator")) if params.get("operator") else None,
        formula1=formula,
        formula2=params.get("formula2"),
        allow_blank=True,
        showErrorMessage=True,
        error=params.get("error_message") or None,
        prompt=params.get("input_message") or None,
    )
    if params.get("error_message"):
        dv.errorTitle = "Invalid value"
    if params.get("input_message"):
        dv.promptTitle = "Input"
    sheet.add_data_validation(dv)
    dv.add(str(params.get("range_ref", "A1")))
    workbook.save(path)
    return {"sheet": sheet.title, "range": params.get("range_ref", "A1"), "type": vtype}


def xl_apply_conditional_formatting(path: str, params: dict[str, Any]) -> dict[str, Any]:
    from openpyxl.formatting.rule import CellIsRule, ColorScaleRule, DataBarRule, FormulaRule

    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    range_ref = str(params.get("range_ref", "A1:A10"))
    rule_type = str(params.get("rule_type", "cell_value"))
    opts = params.get("params") or {}
    if rule_type == "color_scale":
        colors = opts.get("colors") or ["F8696B", "FFEB84", "63BE7B"]
        rule = ColorScaleRule(start_type="min", start_color=colors[0], mid_type="percentile", mid_value=50, mid_color=colors[1], end_type="max", end_color=colors[2])
    elif rule_type == "data_bar":
        rule = DataBarRule(start_type="min", end_type="max", color=_xl_rgb(opts.get("color", "638EC6")))
    elif rule_type == "cell_value":
        from openpyxl.styles import Font, PatternFill
        rule = CellIsRule(
            operator=str(opts.get("operator", "greater")),
            formula=[str(opts.get("formula1", 0))],
            fill=PatternFill(start_color=_xl_rgb(opts.get("fill_color", "FFC7CE")), end_color=_xl_rgb(opts.get("fill_color", "FFC7CE")), fill_type="solid") if opts.get("fill_color", True) else None,
            font=Font(bold=True) if opts.get("bold") else None,
        )
    elif rule_type == "expression":
        rule = FormulaRule(formula=[str(opts.get("formula", "TRUE"))], fill=None)
    elif rule_type == "text_contains":
        from openpyxl.styles import PatternFill
        first = range_ref.split(":")[0]
        text = str(opts.get("text", ""))
        rule = FormulaRule(
            formula=[f'ISNUMBER(SEARCH("{text}",{first}))'],
            fill=PatternFill(start_color=_xl_rgb(opts.get("fill_color", "FFFF00")), end_color=_xl_rgb(opts.get("fill_color", "FFFF00")), fill_type="solid"),
        )
    else:
        raise ValueError(f"unsupported rule_type: {rule_type}")
    sheet.conditional_formatting.add(range_ref, rule)
    workbook.save(path)
    return {"sheet": sheet.title, "range": range_ref, "rule_type": rule_type}


def xl_format_chart(path: str, params: dict[str, Any]) -> dict[str, Any]:
    workbook = _xl_load(path)
    sheet = _xl_sheet(workbook, params.get("sheet"))
    charts = list(sheet._charts)
    if not charts:
        raise ValueError("sheet has no charts")
    raw = params.get("chart", 1)
    index = int(raw) - 1 if isinstance(raw, int) or str(raw).isdigit() else 0
    if index < 0 or index >= len(charts):
        raise IndexError(f"chart index out of range: {index + 1}")
    chart = charts[index]
    if params.get("title") is not None:
        chart.title = str(params["title"])
    if params.get("legend") is not None:
        if params["legend"] is False:
            chart.legend = None
        else:
            positions = {"bottom": "b", "top": "t", "left": "l", "right": "r", "top_right": "tr"}
            raw = str(params["legend"]).lower()
            chart.legend.position = positions.get(raw, raw)
    if params.get("data_labels"):
        from openpyxl.chart.label import DataLabelList
        chart.dataLabels = DataLabelList()
        chart.dataLabels.showVal = True
    if params.get("gridlines") is False:
        try:
            chart.y_axis.majorGridlines = None
        except Exception:
            pass
    colors = params.get("series_colors")
    if isinstance(colors, list):
        for series, color in zip(chart.series, colors):
            try:
                series.graphicalProperties.solidFill = _xl_rgb(color).lstrip("FF") if len(_xl_rgb(color)) == 8 else _xl_rgb(color)
            except Exception:
                pass
    workbook.save(path)
    return {"sheet": sheet.title, "chart": index + 1}


def _embedded_members(path: str) -> list[str]:
    import zipfile

    _require_file(path)
    with zipfile.ZipFile(path, "r") as archive:
        return [n for n in archive.namelist() if n.startswith("embeddings/") and not n.endswith("/")]


def embedded_list(path: str, params: dict[str, Any]) -> dict[str, Any]:
    import zipfile

    members = _embedded_members(path)
    out = []
    with zipfile.ZipFile(path, "r") as archive:
        for index, member in enumerate(members):
            out.append({"index": index, "part": member, "size": archive.getinfo(member).file_size})
    return {"objects": out}


def embedded_extract(path: str, params: dict[str, Any]) -> dict[str, Any]:
    import zipfile

    members = _embedded_members(path)
    index = _int_param(params, "index", 0)
    if index < 0 or index >= len(members):
        raise IndexError(f"embedded index out of range: {index}")
    member = members[index]
    destination = str(params.get("destination") or (os.path.splitext(path)[0] + "_embedded"))
    os.makedirs(destination, exist_ok=True)
    out_path = os.path.join(destination, os.path.basename(member))
    with zipfile.ZipFile(path, "r") as archive:
        data = archive.read(member)
    with open(out_path, "wb") as handle:
        handle.write(data)
    return {"path": out_path, "part": member, "size": len(data)}


def embedded_replace(path: str, params: dict[str, Any]) -> dict[str, Any]:
    replacement = _aux_path(path, params.get("replacement"))
    members = _embedded_members(path)
    if params.get("part"):
        member = str(params["part"])
        if member not in members:
            raise KeyError(f"no such embedded part: {member}")
    else:
        index = _int_param(params, "index", 0)
        if index < 0 or index >= len(members):
            raise IndexError(f"embedded index out of range: {index}")
        member = members[index]
    with open(replacement, "rb") as handle:
        data = handle.read()
    _rewrite_zip_member(path, member, lambda _old: data)
    return {"part": member, "size": len(data)}


OP_SPECS: dict[str, dict[str, Any]] = {
    "ppt_get_presentation_info": {"description": "PowerPoint slide count and slide size (points).", "readOnly": True},
    "ppt_list_slides": {"description": "List slides with title, layout and shape count.", "readOnly": True},
    "ppt_get_slide_content": {"description": "Shapes, positions, text, tables and notes of one slide.", "readOnly": True},
    "ppt_add_slide": {"description": "Add a slide (layout name/index, optional index/title).", "readOnly": False},
    "ppt_delete_slide": {"description": "Delete one slide (1-based).", "readOnly": False},
    "ppt_reorder_slide": {"description": "Move a slide from from_index to to_index (1-based).", "readOnly": False},
    "ppt_set_title": {"description": "Set the title placeholder text of a slide.", "readOnly": False},
    "ppt_add_textbox": {"description": "Add a textbox with text and optional font styling.", "readOnly": False},
    "ppt_set_speaker_notes": {"description": "Set speaker notes of a slide.", "readOnly": False},
    "ppt_find_replace_text": {"description": "Replace text in slides (optionally one slide).", "readOnly": False},
    "ppt_create_presentation": {"description": "Create a new .pptx (optional template).", "readOnly": False},
    "ppt_add_image": {"description": "Insert an image with optional size.", "readOnly": False},
    "ppt_add_table": {"description": "Insert a table and fill a 2D data array.", "readOnly": False},
    "ppt_add_shape": {"description": "Insert a shape with fill, line, text and font styling.", "readOnly": False},
    "ppt_delete_shape": {"description": "Delete a shape by id/name/title.", "readOnly": False},
    "ppt_set_shape_position": {"description": "Move/resize/rotate a shape (points).", "readOnly": False},
    "ppt_set_shape_format": {"description": "Set fill/gradient/line/dash/corner radius of a shape.", "readOnly": False},
    "ppt_set_text_style": {"description": "Set font size/bold/italic/color/name on shape text.", "readOnly": False},
    "ppt_align_shapes": {"description": "Align shapes left/center/right/top/middle/bottom.", "readOnly": False},
    "ppt_distribute_shapes": {"description": "Distribute 3+ shapes evenly (horizontal/vertical).", "readOnly": False},
    "ppt_set_background": {"description": "Set slide or master background color.", "readOnly": False},
    "ppt_set_master_background": {"description": "Set the slide master background color.", "readOnly": False},
    "ppt_set_shape_order": {"description": "Change shape z-order (front/back/forward/backward).", "readOnly": False},
    "ppt_set_paragraph_format": {"description": "Line spacing, space before/after, alignment, anchor, margins.", "readOnly": False},
    "ppt_get_theme": {"description": "Read theme colors and major/minor fonts.", "readOnly": True},
    "ppt_set_theme_colors": {"description": "Update theme color scheme entries.", "readOnly": False},
    "ppt_set_theme_fonts": {"description": "Update theme major/minor fonts.", "readOnly": False},
    "ppt_add_chart": {"description": "Insert a chart from categories/series data.", "readOnly": False},
    "ppt_add_bullet_list": {"description": "Fill a placeholder/textbox with a bullet list.", "readOnly": False},
    "ppt_add_hyperlink": {"description": "Attach a URL or slide jump to a shape.", "readOnly": False},
    "ppt_list_sections": {"description": "List PowerPoint sections and their slide numbers.", "readOnly": True},
    "ppt_set_transition": {"description": "Set slide transition (fade/push/wipe/cover/split/zoom).", "readOnly": False},
    "ppt_list_animations": {"description": "List transition and animation effects of a slide.", "readOnly": True},
    "ppt_add_media": {"description": "Embed a video/audio file with optional poster.", "readOnly": False},
    "ppt_apply_theme": {"description": "Apply a theme1.xml from a .thmx/.potx.", "readOnly": False},
    "ppt_format_chart": {"description": "Set chart title, legend, labels, gridlines, axis bounds, series colors.", "readOnly": False},
    "doc_get_document_info": {"description": "Word paragraph/table/section counts and core properties.", "readOnly": True},
    "doc_get_full_text": {"description": "Return all paragraph text of a .docx.", "readOnly": True},
    "doc_get_outline": {"description": "Heading outline with paragraph indexes.", "readOnly": True},
    "doc_get_paragraph": {"description": "Read paragraphs with style and alignment.", "readOnly": True},
    "doc_add_paragraph": {"description": "Append a paragraph with optional style.", "readOnly": False},
    "doc_insert_paragraph": {"description": "Insert a paragraph before an index (1-based).", "readOnly": False},
    "doc_delete_paragraph": {"description": "Delete one or more paragraphs from an index.", "readOnly": False},
    "doc_find_replace": {"description": "Replace text in paragraphs, tables, headers and footers.", "readOnly": False},
    "doc_apply_style": {"description": "Apply a style to one paragraph.", "readOnly": False},
    "doc_add_heading": {"description": "Append a Heading N paragraph.", "readOnly": False},
    "doc_create_document": {"description": "Create a new .docx (optional template).", "readOnly": False},
    "doc_insert_image": {"description": "Insert an image with optional width/height (points).", "readOnly": False},
    "doc_insert_table": {"description": "Insert a table and fill a 2D data array.", "readOnly": False},
    "doc_format_table": {"description": "Format a table (style, header, widths, autofit).", "readOnly": False},
    "doc_insert_header": {"description": "Set a section header text.", "readOnly": False},
    "doc_insert_footer": {"description": "Set a section footer text.", "readOnly": False},
    "doc_insert_page_break": {"description": "Append a hard page break.", "readOnly": False},
    "doc_add_bullet_list": {"description": "Append a bullet list (items or {text,level}).", "readOnly": False},
    "doc_add_numbered_list": {"description": "Append a numbered list (items or {text,level}).", "readOnly": False},
    "doc_set_paragraph_alignment": {"description": "Set paragraph alignment.", "readOnly": False},
    "doc_set_text_style": {"description": "Set font size/bold/italic/underline/name/color on a paragraph.", "readOnly": False},
    "doc_set_page_margins": {"description": "Set page margins (cm/mm/in/pt).", "readOnly": False},
    "doc_set_default_font": {"description": "Set the Normal style font name/size.", "readOnly": False},
    "doc_add_hyperlink": {"description": "Append a hyperlink to the last paragraph.", "readOnly": False},
    "doc_add_page_numbers": {"description": "Insert PAGE fields into footers.", "readOnly": False},
    "doc_update_fields": {"description": "Mark fields (TOC etc.) to update when opened.", "readOnly": False},
    "doc_insert_table_of_contents": {"description": "Insert a TOC field.", "readOnly": False},
    "doc_insert_table_of_figures": {"description": "Insert a table-of-figures field.", "readOnly": False},
    "doc_add_caption": {"description": "Insert a caption with a SEQ field.", "readOnly": False},
    "doc_insert_section_break": {"description": "Insert a section break (next_page/continuous/even/odd).", "readOnly": False},
    "doc_set_columns": {"description": "Set newspaper columns for a section.", "readOnly": False},
    "doc_set_page_setup": {"description": "Orientation, gutter and mirrored margins.", "readOnly": False},
    "doc_set_paragraph_format": {"description": "Line spacing, space before/after, indents, keep-with-next, alignment.", "readOnly": False},
    "xl_get_workbook_info": {"description": "Sheet names, dimensions and active sheet.", "readOnly": True},
    "xl_get_used_range": {"description": "Used range values per sheet (capped).", "readOnly": True},
    "xl_get_range_values": {"description": "Read a range (e.g. A1:D10) as a 2D array.", "readOnly": True},
    "xl_get_cell_formula": {"description": "Read formulas and cached values for a range.", "readOnly": True},
    "xl_set_cell": {"description": "Write one cell value.", "readOnly": False},
    "xl_set_range": {"description": "Paste a 2D matrix from a start cell.", "readOnly": False},
    "xl_set_formula": {"description": "Write a formula into a cell.", "readOnly": False},
    "xl_add_sheet": {"description": "Add a sheet (optional index).", "readOnly": False},
    "xl_delete_sheet": {"description": "Delete a sheet by name.", "readOnly": False},
    "xl_rename_sheet": {"description": "Rename a sheet.", "readOnly": False},
    "xl_clear_range": {"description": "Clear values in a range.", "readOnly": False},
    "xl_freeze_panes": {"description": "Freeze rows/columns at a cell (e.g. A2).", "readOnly": False},
    "xl_set_column_width": {"description": "Set a column width (number or 'auto').", "readOnly": False},
    "xl_create_workbook": {"description": "Create a new .xlsx workbook.", "readOnly": False},
    "xl_insert_rows": {"description": "Insert rows at a position.", "readOnly": False},
    "xl_delete_rows": {"description": "Delete rows from a position.", "readOnly": False},
    "xl_insert_columns": {"description": "Insert columns at a position.", "readOnly": False},
    "xl_delete_columns": {"description": "Delete columns from a position.", "readOnly": False},
    "xl_merge_cells": {"description": "Merge a range and center it.", "readOnly": False},
    "xl_set_row_height": {"description": "Set a row height (number or 'auto').", "readOnly": False},
    "xl_set_autofilter": {"description": "Enable/disable AutoFilter.", "readOnly": False},
    "xl_set_cell_format": {"description": "Font, fill, number format, alignment for a range.", "readOnly": False},
    "xl_sort_range": {"description": "Sort a range by a column (values).", "readOnly": False},
    "xl_copy_range": {"description": "Copy a range (values + styles) to a target.", "readOnly": False},
    "xl_create_table": {"description": "Turn a range into an Excel table.", "readOnly": False},
    "xl_find_replace": {"description": "Find/replace text across sheets or a range.", "readOnly": False},
    "xl_add_chart": {"description": "Insert a chart from a data range.", "readOnly": False},
    "xl_add_data_validation": {"description": "Add data validation (list/whole/decimal/...).", "readOnly": False},
    "xl_apply_conditional_formatting": {"description": "Add conditional formatting (cell/expression/text/color scale/data bar).", "readOnly": False},
    "xl_format_chart": {"description": "Set chart title, legend, labels, gridlines, series colors.", "readOnly": False},
    "embedded_list": {"description": "List OLE package objects embedded in an Office file.", "readOnly": True},
    "embedded_extract": {"description": "Extract one embedded OLE object by index.", "readOnly": False},
    "embedded_replace": {"description": "Replace one embedded OLE object by index/part.", "readOnly": False},
}

HANDLERS: dict[str, Callable[[str, dict[str, Any]], dict[str, Any]]] = {
    "ppt_get_presentation_info": ppt_get_presentation_info,
    "ppt_list_slides": ppt_list_slides,
    "ppt_get_slide_content": ppt_get_slide_content,
    "ppt_add_slide": ppt_add_slide,
    "ppt_delete_slide": ppt_delete_slide,
    "ppt_reorder_slide": ppt_reorder_slide,
    "ppt_set_title": ppt_set_title,
    "ppt_add_textbox": ppt_add_textbox,
    "ppt_set_speaker_notes": ppt_set_speaker_notes,
    "ppt_find_replace_text": ppt_find_replace_text,
    "ppt_create_presentation": ppt_create_presentation,
    "ppt_add_image": ppt_add_image,
    "ppt_add_table": ppt_add_table,
    "ppt_add_shape": ppt_add_shape,
    "ppt_delete_shape": ppt_delete_shape,
    "ppt_set_shape_position": ppt_set_shape_position,
    "ppt_set_shape_format": ppt_set_shape_format,
    "ppt_set_text_style": ppt_set_text_style,
    "ppt_align_shapes": ppt_align_shapes,
    "ppt_distribute_shapes": ppt_distribute_shapes,
    "ppt_set_background": ppt_set_background,
    "ppt_set_master_background": ppt_set_master_background,
    "ppt_set_shape_order": ppt_set_shape_order,
    "ppt_set_paragraph_format": ppt_set_paragraph_format,
    "ppt_get_theme": ppt_get_theme,
    "ppt_set_theme_colors": ppt_set_theme_colors,
    "ppt_set_theme_fonts": ppt_set_theme_fonts,
    "ppt_add_chart": ppt_add_chart,
    "ppt_add_bullet_list": ppt_add_bullet_list,
    "ppt_add_hyperlink": ppt_add_hyperlink,
    "ppt_list_sections": ppt_list_sections,
    "ppt_set_transition": ppt_set_transition,
    "ppt_list_animations": ppt_list_animations,
    "ppt_add_media": ppt_add_media,
    "ppt_apply_theme": ppt_apply_theme,
    "ppt_format_chart": ppt_format_chart,
    "doc_get_document_info": doc_get_document_info,
    "doc_get_full_text": doc_get_full_text,
    "doc_get_outline": doc_get_outline,
    "doc_get_paragraph": doc_get_paragraph,
    "doc_add_paragraph": doc_add_paragraph,
    "doc_insert_paragraph": doc_insert_paragraph,
    "doc_delete_paragraph": doc_delete_paragraph,
    "doc_find_replace": doc_find_replace,
    "doc_apply_style": doc_apply_style,
    "doc_add_heading": doc_add_heading,
    "doc_create_document": doc_create_document,
    "doc_insert_image": doc_insert_image,
    "doc_insert_table": doc_insert_table,
    "doc_format_table": doc_format_table,
    "doc_insert_header": doc_insert_header,
    "doc_insert_footer": doc_insert_footer,
    "doc_insert_page_break": doc_insert_page_break,
    "doc_add_bullet_list": doc_add_bullet_list,
    "doc_add_numbered_list": doc_add_numbered_list,
    "doc_set_paragraph_alignment": doc_set_paragraph_alignment,
    "doc_set_text_style": doc_set_text_style,
    "doc_set_page_margins": doc_set_page_margins,
    "doc_set_default_font": doc_set_default_font,
    "doc_add_hyperlink": doc_add_hyperlink,
    "doc_add_page_numbers": doc_add_page_numbers,
    "doc_update_fields": doc_update_fields,
    "doc_insert_table_of_contents": doc_insert_table_of_contents,
    "doc_insert_table_of_figures": doc_insert_table_of_figures,
    "doc_add_caption": doc_add_caption,
    "doc_insert_section_break": doc_insert_section_break,
    "doc_set_columns": doc_set_columns,
    "doc_set_page_setup": doc_set_page_setup,
    "doc_set_paragraph_format": doc_set_paragraph_format,
    "xl_get_workbook_info": xl_get_workbook_info,
    "xl_get_used_range": xl_get_used_range,
    "xl_get_range_values": xl_get_range_values,
    "xl_get_cell_formula": xl_get_cell_formula,
    "xl_set_cell": xl_set_cell,
    "xl_set_range": xl_set_range,
    "xl_set_formula": xl_set_formula,
    "xl_add_sheet": xl_add_sheet,
    "xl_delete_sheet": xl_delete_sheet,
    "xl_rename_sheet": xl_rename_sheet,
    "xl_clear_range": xl_clear_range,
    "xl_freeze_panes": xl_freeze_panes,
    "xl_set_column_width": xl_set_column_width,
    "xl_create_workbook": xl_create_workbook,
    "xl_insert_rows": xl_insert_rows,
    "xl_delete_rows": xl_delete_rows,
    "xl_insert_columns": xl_insert_columns,
    "xl_delete_columns": xl_delete_columns,
    "xl_merge_cells": xl_merge_cells,
    "xl_set_row_height": xl_set_row_height,
    "xl_set_autofilter": xl_set_autofilter,
    "xl_set_cell_format": xl_set_cell_format,
    "xl_sort_range": xl_sort_range,
    "xl_copy_range": xl_copy_range,
    "xl_create_table": xl_create_table,
    "xl_find_replace": xl_find_replace,
    "xl_add_chart": xl_add_chart,
    "xl_add_data_validation": xl_add_data_validation,
    "xl_apply_conditional_formatting": xl_apply_conditional_formatting,
    "xl_format_chart": xl_format_chart,
    "embedded_list": embedded_list,
    "embedded_extract": embedded_extract,
    "embedded_replace": embedded_replace,
}

CREATE_OPS = {"ppt_create_presentation", "doc_create_document", "xl_create_workbook"}


def list_ops() -> list[dict[str, Any]]:
    return [
        {"name": name, "description": spec["description"], "readOnly": spec["readOnly"]}
        for name, spec in sorted(OP_SPECS.items())
    ]


def run_office_op(path: str, op: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    handler = HANDLERS.get(op)
    if handler is None:
        raise ValueError(f"unsupported office op: {op}")
    if op not in CREATE_OPS:
        _require_file(path)
    result = handler(path, params or {})
    return {"op": op, "result": result}
