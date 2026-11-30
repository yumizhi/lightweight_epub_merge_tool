from __future__ import annotations

import posixpath
import shutil
import warnings
import zipfile
from pathlib import Path

from .epub_io import (
    atomic_output,
    build_flat_nav_html,
    build_opf,
    read_book_summary,
    resource_compression,
    write_epub_container,
    write_mimetype_first,
)
from .errors import EpubMergeError, ManifestError
from .merge_record import MERGE_MANIFEST_PATH, require_manifest
from .models import ManifestItem, TocEntry
from .resources import archive_path, resolve_path, rewrite_references


def split_epub(input_path: Path | str, out_dir: Path | str, *, heuristic: bool = False) -> list[Path]:
    input_path = Path(input_path).expanduser()
    out_dir = Path(out_dir).expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(input_path) as archive:
        try:
            record = archive.read(MERGE_MANIFEST_PATH)
        except KeyError as exc:
            if not heuristic:
                raise ManifestError("missing epub-merge-tool manifest; use --heuristic for best-effort split") from exc
            summary = read_book_summary(input_path, archive)
        else:
            manifest = require_manifest(record, archive.NameToInfo.__contains__)
            return _split_from_manifest(archive, manifest, out_dir)

    warnings.warn("heuristic split is best-effort and not logically lossless", UserWarning, stacklevel=2)
    output = out_dir / _safe_title_filename(summary.title)
    with atomic_output(output) as pending:
        shutil.copyfile(input_path, pending)
    return [output]


def _split_from_manifest(archive: zipfile.ZipFile, manifest: dict, out_dir: Path) -> list[Path]:
    outputs: list[Path] = []
    for source in manifest["sources"]:
        output = out_dir / source["basename"]
        try:
            with atomic_output(output) as pending, zipfile.ZipFile(pending, "w", compression=zipfile.ZIP_DEFLATED) as out:
                _restore_volume(archive, source, out)
        except (EpubMergeError, OSError, zipfile.BadZipFile, KeyError) as exc:
            completed = ", ".join(item.name for item in outputs)
            detail = f". Restored before failure: {completed}" if completed else ""
            raise ManifestError(f"{output.name}: could not restore volume: {exc}{detail}") from exc
        outputs.append(output)
    return outputs


def _restore_volume(archive: zipfile.ZipFile, source: dict, out: zipfile.ZipFile) -> None:
    items = [
        ManifestItem(
            item_id=file["id"],
            href=file["href"],
            media_type=file["media_type"],
            properties=tuple(prop for prop in file.get("properties", []) if prop != "nav"),
        )
        for file in source["files"]
    ]
    toc = [TocEntry(entry["title"], entry["href"], entry.get("depth", 0)) for entry in source["toc"]]
    opf_path = archive_path(source["opf_path"])
    opf_dir = posixpath.dirname(opf_path)
    paths = {resolve_path(opf_dir, item.href) for item in items}
    nav_href = "epub-toolkit-nav.xhtml"
    while resolve_path(opf_dir, nav_href) in paths:
        nav_href = "_" + nav_href

    write_mimetype_first(out)
    write_epub_container(out, opf_path)
    out.writestr(
        resolve_path(opf_dir, nav_href),
        build_flat_nav_html(source["title"], toc[0].href if toc else "#", toc),
    )
    out.writestr(
        opf_path,
        build_opf(
            source["title"], source.get("language") or "en", source.get("creators") or (),
            items, source["spine"], nav_href=nav_href, package_metadata=source.get("package_metadata"),
        ),
    )
    for file in source["files"]:
        href = file["href"]
        data = archive.read(resolve_path("OEBPS", file["merged_href"]))
        edits = source.get("reference_edits", {}).get(href)
        if edits:
            data = _restore_references(data, file["media_type"], edits, href)
        else:
            reverse = {new: old for old, new in source.get("rewrites", {}).get(href, {}).items()}
            if reverse:
                data = rewrite_references(data, file["media_type"], lambda value: reverse.get(value, value))
        out.writestr(resolve_path(opf_dir, href), data, compress_type=resource_compression(file["media_type"]))


def _restore_references(data: bytes, media_type: str, edits: list, href: str) -> bytes:
    position = index = 0

    def restore(value):
        nonlocal position, index
        if index < len(edits) and position == edits[index][0]:
            value = edits[index][1]
            index += 1
        position += 1
        return value

    result = rewrite_references(data, media_type, restore)
    if index != len(edits):
        raise ManifestError(f"cannot restore references in {href}")
    return result


def _safe_title_filename(title: str) -> str:
    safe = "".join(ch if ch.isalnum() or ch in {" ", ".", "-", "_"} else "_" for ch in title).strip()
    return f"{safe or 'split'}.epub"
