from __future__ import annotations

import hashlib
from contextlib import contextmanager
from tempfile import NamedTemporaryFile
import uuid
from datetime import datetime, timezone
from urllib.parse import quote
import mimetypes
import posixpath
import zipfile
from pathlib import Path, PurePosixPath
from typing import Iterable
import xml.etree.ElementTree as ET

from .errors import InvalidEpubError
from .models import BookSummary, ManifestItem, SourceBook, TocEntry
from .resources import resolve_path
from .merge_record import MERGE_MANIFEST_PATH, require_manifest


OPF_NS = "http://www.idpf.org/2007/opf"
DC_NS = "http://purl.org/dc/elements/1.1/"
CONTAINER_NS = "urn:oasis:names:tc:opendocument:xmlns:container"
XHTML_NS = "http://www.w3.org/1999/xhtml"
EPUB_MIMETYPE = "application/epub+zip"
NS = {"opf": OPF_NS, "dc": DC_NS, "c": CONTAINER_NS, "xhtml": XHTML_NS}

ET.register_namespace("", OPF_NS)
ET.register_namespace("dc", DC_NS)


def safe_basename(path: Path) -> str:
    name = path.name
    if not name or name in {".", ".."} or "/" in name or "\\" in name:
        raise InvalidEpubError(f"Unsafe source basename: {name!r}")
    if PurePosixPath(name).name != name:
        raise InvalidEpubError(f"Unsafe source basename: {name!r}")
    return name


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_source_book(path: Path) -> SourceBook:
    path = Path(path).expanduser()
    if not path.exists():
        raise InvalidEpubError(f"Input file not found: {path}")
    with zipfile.ZipFile(path) as archive:
        summary = read_book_summary(path, archive)
        data = {
            item.href: _read_member(archive, _join_opf(summary.opf_dir, item.href), summary.basename)
            for item in summary.manifest_items
        }
    return SourceBook(**vars(summary), sha256=sha256_file(path), item_data=data)


def read_book_summary(path: Path, zf: zipfile.ZipFile) -> BookSummary:
    basename = safe_basename(path)
    if "META-INF/encryption.xml" in zf.NameToInfo:
        raise InvalidEpubError(f"{basename}: encrypted or obfuscated resources are not supported")
    opf_path = _read_opf_path(zf)
    opf_dir = str(PurePosixPath(opf_path).parent)
    if opf_dir == ".":
        opf_dir = ""
    opf_root = _parse_xml(_read_member(zf, opf_path, basename), f"{basename}:{opf_path}")
    manifest = _required(opf_root.find("opf:manifest", NS), f"{basename}: missing manifest")
    spine = _required(opf_root.find("opf:spine", NS), f"{basename}: missing spine")

    if (any(node.get("property") == "rendition:layout" and _text(node) == "pre-paginated" for node in opf_root.findall(".//opf:meta", NS))
            or any("rendition:layout-pre-paginated" in (node.get("properties") or "").split() for node in spine.findall("opf:itemref", NS))):
        raise InvalidEpubError(f"{basename}: fixed-layout EPUBs are not supported")
    if any(node.get("media-overlay") for node in manifest.findall("opf:item", NS)):
        raise InvalidEpubError(f"{basename}: EPUB media overlays are not supported")
    title = _text(opf_root.find(".//dc:title", NS)) or path.stem
    language = _text(opf_root.find(".//dc:language", NS)) or "en"
    creators = tuple(
        text for node in opf_root.findall(".//dc:creator", NS) if (text := _text(node))
    )

    items: list[ManifestItem] = []
    id_to_item: dict[str, ManifestItem] = {}
    for idx, node in enumerate(manifest.findall("opf:item", NS)):
        item_id = node.get("id") or f"item{idx}"
        href = _required_attr(node, "href", f"{basename}: manifest item missing href")
        media_type = node.get("media-type") or mimetypes.guess_type(href)[0]
        if not media_type:
            raise InvalidEpubError(f"{basename}: manifest item {href!r} missing media-type")
        properties = tuple((node.get("properties") or "").split())
        item = ManifestItem(item_id, href, media_type, properties)
        if item_id in id_to_item:
            raise InvalidEpubError(f"{basename}: duplicate manifest IDs")
        items.append(item)
        id_to_item[item_id] = item
        if _join_opf(opf_dir, href) not in zf.NameToInfo:
            raise InvalidEpubError(f"{basename}: missing resource {href}")

    spine_ids: list[str] = []
    for node in spine.findall("opf:itemref", NS):
        idref = _required_attr(node, "idref", f"{basename}: spine item missing idref")
        if idref not in id_to_item:
            raise InvalidEpubError(f"{basename}: spine references missing manifest id {idref!r}")
        spine_ids.append(idref)
    if not spine_ids:
        raise InvalidEpubError(f"{basename}: spine is empty")

    cover_meta = opf_root.find(".//opf:meta[@name='cover']", NS)
    if cover_meta is not None:
        cover_id = cover_meta.get("content")
        cover = id_to_item.get(cover_id)
        if cover and "cover-image" not in cover.properties:
            updated = ManifestItem(cover.item_id, cover.href, cover.media_type, (*cover.properties, "cover-image"))
            items[items.index(cover)] = updated
            id_to_item[cover.item_id] = updated
    identifier_id = opf_root.get("unique-identifier")
    identifier = next((node for node in opf_root.findall(".//dc:identifier", NS) if node.get("id") == identifier_id), opf_root.find(".//dc:identifier", NS))
    package_metadata = {key: _text(opf_root.find(f".//dc:{key}", NS)) for key in ["publisher", "description", "rights", "date"]}
    package_metadata.update(identifier=_text(identifier), subjects=[text for node in opf_root.findall(".//dc:subject", NS) if (text := _text(node))], pageProgressionDirection=spine.get("page-progression-direction"), spine=[{key: node.get(key) for key in ["linear", "properties"] if node.get(key)} for node in spine.findall("opf:itemref", NS)])
    toc = _read_toc(zf, opf_dir, items, spine_ids, id_to_item, spine, basename)
    return BookSummary(
        path=path,
        basename=basename,
        opf_path=opf_path,
        opf_dir=opf_dir,
        title=title,
        language=language,
        creators=creators,
        manifest_items=tuple(items),
        spine_ids=tuple(spine_ids),
        toc=tuple(toc),
        package_metadata=package_metadata,
        items_by_id=id_to_item,
    )


@contextmanager
def atomic_output(path: Path):
    with NamedTemporaryFile(dir=path.parent, prefix=".epub-toolkit-", delete=False) as temporary:
        pending = Path(temporary.name)
    try:
        yield pending
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


_STORED_RESOURCES = {"image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "font/woff2"}


def resource_compression(media_type: str) -> int:
    return zipfile.ZIP_STORED if media_type.lower() in _STORED_RESOURCES else zipfile.ZIP_DEFLATED


def write_epub_container(zf: zipfile.ZipFile, opf_path: str = "OEBPS/content.opf") -> None:
    zf.writestr(
        "META-INF/container.xml",
        f"""<?xml version="1.0"?>
<container version="1.0" xmlns="{CONTAINER_NS}">
  <rootfiles>
    <rootfile full-path="{quote(opf_path, safe='/')}" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
""",
        compress_type=zipfile.ZIP_DEFLATED,
    )


def write_mimetype_first(zf: zipfile.ZipFile) -> None:
    zf.writestr("mimetype", EPUB_MIMETYPE, compress_type=zipfile.ZIP_STORED)


def build_nav_html(book_title: str, book_href: str, children: Iterable[tuple[str, str, list[TocEntry]]]) -> bytes:
    entries = []
    for title, href, chapters in children:
        entries.append(TocEntry(title, href))
        entries.extend(TocEntry(entry.title, entry.href, entry.depth + 1) for entry in chapters)
    return build_flat_nav_html(book_title, book_href, entries)


def build_flat_nav_html(book_title: str, book_href: str, entries: Iterable[TocEntry]) -> bytes:
    root = ET.Element("html", {"xmlns": XHTML_NS, "xmlns:epub": "http://www.idpf.org/2007/ops"})
    head = ET.SubElement(root, "head")
    ET.SubElement(head, "title").text = book_title
    body = ET.SubElement(root, "body")
    nav = ET.SubElement(body, "nav", {"epub:type": "toc", "id": "toc"})
    lists = [ET.SubElement(nav, "ol")]
    last_li = None
    for entry in entries:
        depth = min(entry.depth, len(lists)) if last_li is not None else 0
        if depth >= len(lists):
            lists.append(ET.SubElement(last_li, "ol"))
        else:
            lists = lists[:depth + 1]
        last_li = ET.SubElement(lists[-1], "li")
        ET.SubElement(last_li, "a" if entry.href else "span", {"href": entry.href} if entry.href else {}).text = entry.title
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def build_opf(
    title: str,
    language: str,
    creators: Iterable[str],
    manifest_items: Iterable[ManifestItem],
    spine_item_ids: Iterable[str],
    nav_href: str = "nav-merged.xhtml",
    package_metadata: dict | None = None,
) -> bytes:
    package_metadata = package_metadata or {}
    pkg = ET.Element(f"{{{OPF_NS}}}package", {"version": "3.0", "unique-identifier": "bookid"})
    metadata = ET.SubElement(pkg, f"{{{OPF_NS}}}metadata")
    ET.SubElement(metadata, f"{{{DC_NS}}}identifier", {"id": "bookid"}).text = package_metadata.get("identifier") or f"urn:uuid:{uuid.uuid4()}"
    ET.SubElement(metadata, f"{{{DC_NS}}}title").text = title
    ET.SubElement(metadata, f"{{{DC_NS}}}language").text = language
    for creator in creators:
        ET.SubElement(metadata, f"{{{DC_NS}}}creator").text = creator
    ET.SubElement(metadata, f"{{{OPF_NS}}}meta", {"property": "dcterms:modified"}).text = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    for key in ["publisher", "description", "rights", "date"]:
        if package_metadata.get(key):
            ET.SubElement(metadata, f"{{{DC_NS}}}{key}").text = package_metadata[key]
    for subject in package_metadata.get("subjects", []):
        ET.SubElement(metadata, f"{{{DC_NS}}}subject").text = subject
    manifest = ET.SubElement(pkg, f"{{{OPF_NS}}}manifest")
    manifest_items = list(manifest_items)
    nav_id = "nav"
    while any(item.item_id == nav_id for item in manifest_items):
        nav_id = "_" + nav_id
    ET.SubElement(
        manifest,
        f"{{{OPF_NS}}}item",
        {
            "id": nav_id,
            "href": nav_href,
            "media-type": "application/xhtml+xml",
            "properties": "nav",
        },
    )
    for item in manifest_items:
        attrs = {"id": item.item_id, "href": item.href, "media-type": item.media_type}
        props = tuple(prop for prop in item.properties if prop != "nav")
        if props:
            attrs["properties"] = " ".join(props)
        ET.SubElement(manifest, f"{{{OPF_NS}}}item", attrs)
    spine = ET.SubElement(pkg, f"{{{OPF_NS}}}spine")
    if package_metadata.get("pageProgressionDirection"):
        spine.set("page-progression-direction", package_metadata["pageProgressionDirection"])
    for index, item_id in enumerate(spine_item_ids):
        attrs = {"idref": item_id}
        recorded_spine = package_metadata.get("spine", [])
        if index < len(recorded_spine):
            attrs.update({key: value for key, value in recorded_spine[index].items() if value})
        ET.SubElement(spine, f"{{{OPF_NS}}}itemref", attrs)
    return ET.tostring(pkg, encoding="utf-8", xml_declaration=True)


def _read_opf_path(zf: zipfile.ZipFile) -> str:
    try:
        root = _parse_xml(zf.read("META-INF/container.xml"), "META-INF/container.xml")
    except KeyError as exc:
        raise InvalidEpubError("missing META-INF/container.xml") from exc
    node = root.find(".//c:rootfile", NS)
    if node is None:
        raise InvalidEpubError("missing rootfile in container.xml")
    return resolve_path("", _required_attr(node, "full-path", "rootfile missing full-path"))


def _read_toc(
    zf: zipfile.ZipFile,
    opf_dir: str,
    items: list[ManifestItem],
    spine_ids: list[str],
    id_to_item: dict[str, ManifestItem],
    spine_node: ET.Element,
    basename: str,
) -> list[TocEntry]:
    nav_item = next((item for item in items if "nav" in item.properties), None)
    if nav_item is not None:
        nav_data = _read_member(zf, _join_opf(opf_dir, nav_item.href), basename)
        return _relative_toc(_parse_nav(nav_data, basename), opf_dir, resolve_path(opf_dir, nav_item.href))
    ncx_item = _find_ncx_item(items, spine_node)
    if ncx_item is not None:
        ncx_data = _read_member(zf, _join_opf(opf_dir, ncx_item.href), basename)
        return _relative_toc(_parse_ncx(ncx_data, basename), opf_dir, resolve_path(opf_dir, ncx_item.href))
    toc: list[TocEntry] = []
    for index, item_id in enumerate(spine_ids, start=1):
        item = id_to_item[item_id]
        toc.append(TocEntry(f"Chapter {index}", item.href))
    return toc


def _find_ncx_item(items: list[ManifestItem], spine_node: ET.Element) -> ManifestItem | None:
    toc_id = spine_node.get("toc")
    if toc_id:
        for item in items:
            if item.item_id == toc_id:
                return item
        raise InvalidEpubError(f"spine references missing NCX item {toc_id!r}")
    for item in items:
        if item.media_type == "application/x-dtbncx+xml" or item.href.lower().endswith(".ncx"):
            return item
    return None


def _parse_nav(data: bytes, basename: str) -> list[TocEntry]:
    root = _parse_xml(data, f"{basename}:nav")
    toc_node = None
    for node in root.iter():
        if _local_name(node.tag) == "nav" and "toc" in (node.get(f"{{http://www.idpf.org/2007/ops}}type") or node.get("type") or "").split():
            toc_node = node
            break
    if toc_node is None:
        for node in root.iter():
            if _local_name(node.tag) == "nav":
                toc_node = node
                break
    if toc_node is None:
        raise InvalidEpubError(f"{basename}: nav file has no nav element")
    entries = []
    def visit(node, depth=0):
        if _local_name(node.tag) == "ol":
            depth += 1
        if _local_name(node.tag) == "li":
            label = next((child for child in node if _local_name(child.tag) in {"a", "span"}), None)
            if label is not None:
                title = "".join(label.itertext()).strip()
                if title:
                    entries.append(TocEntry(title, label.get("href") or "", max(0, depth - 1)))
        for child in node:
            visit(child, depth)
    visit(toc_node)
    if not any(entry.href for entry in entries):
        raise InvalidEpubError(f"{basename}: nav file has no TOC links")
    return entries


def _parse_ncx(data: bytes, basename: str) -> list[TocEntry]:
    root = _parse_xml(data, f"{basename}:toc.ncx")
    entries: list[TocEntry] = []
    parents = {child: parent for parent in root.iter() for child in parent}
    for node in root.iter():
        if _local_name(node.tag) != "navPoint":
            continue
        title = ""
        href = ""
        for child in node.iter():
            if _local_name(child.tag) == "text" and child.text:
                title = child.text.strip()
                break
        for child in node.iter():
            if _local_name(child.tag) == "content" and child.get("src"):
                href = child.get("src") or ""
                break
        if title and href:
            depth = 0
            parent = parents.get(node)
            while parent is not None:
                if _local_name(parent.tag) == "navPoint":
                    depth += 1
                parent = parents.get(parent)
            entries.append(TocEntry(title, href, depth))
    if not entries:
        raise InvalidEpubError(f"{basename}: toc.ncx has no navPoint entries")
    return entries


def _read_member(zf: zipfile.ZipFile, name: str, basename: str) -> bytes:
    try:
        return zf.read(name)
    except KeyError as exc:
        raise InvalidEpubError(f"{basename}: missing zip member {name!r}") from exc


def _join_opf(opf_dir: str, href: str) -> str:
    return resolve_path(opf_dir, href)


def _parse_xml(data: bytes, label: str) -> ET.Element:
    try:
        return ET.fromstring(data)
    except ET.ParseError as exc:
        raise InvalidEpubError(f"invalid XML in {label}") from exc


def _required(value, message: str):
    if value is None:
        raise InvalidEpubError(message)
    return value


def _required_attr(node: ET.Element, name: str, message: str) -> str:
    value = node.get(name)
    if not value:
        raise InvalidEpubError(message)
    return value


def _text(node: ET.Element | None) -> str | None:
    if node is None or node.text is None:
        return None
    value = node.text.strip()
    return value or None


def _local_name(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


def _relative_toc(entries: list[TocEntry], opf_dir: str, nav_path: str) -> list[TocEntry]:
    import re
    result = []
    for entry in entries:
        if not entry.href:
            result.append(entry)
            continue
        suffix = re.search(r"[?#].*$", entry.href)
        target = nav_path if entry.href.startswith(("#", "?")) else resolve_path(posixpath.dirname(nav_path), entry.href)
        href = quote(posixpath.relpath(target, opf_dir or "."), safe="/") + (suffix.group() if suffix else "")
        result.append(TocEntry(entry.title, href, entry.depth))
    return result
