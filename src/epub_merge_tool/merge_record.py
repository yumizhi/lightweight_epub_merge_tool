from __future__ import annotations

import json
from pathlib import PurePosixPath

from .errors import EpubMergeError, ManifestError
from .resources import archive_path, resolve_path

MERGE_MANIFEST_PATH = "META-INF/epub-merge-tool.json"


def _strings(value):
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _depth(value):
    return type(value) is int and value >= 0


def _valid_toc(entry):
    return (isinstance(entry, dict)
            and all(isinstance(entry.get(key), str) for key in ("title", "href"))
            and _depth(entry.get("depth", 0)))


def _valid_metadata(metadata):
    text_fields = ("identifier", "publisher", "description", "rights", "date", "pageProgressionDirection")
    return (isinstance(metadata, dict)
            and all(metadata.get(key) is None or isinstance(metadata[key], str) for key in text_fields)
            and _strings(metadata.get("subjects", []))
            and isinstance(metadata.get("spine", []), list)
            and all(isinstance(item, dict)
                    and all(item.get(key) is None or isinstance(item[key], str) for key in ("linear", "properties"))
                    for item in metadata.get("spine", [])))


def _validate_source(source, seen, has_member):
    if (not isinstance(source, dict)
            or not all(isinstance(source.get(key), str) for key in ("basename", "title", "opf_path"))
            or not isinstance(source.get("language", "en"), str)
            or not _strings(source.get("creators", []))
            or not isinstance(source.get("files"), list)
            or not _strings(source.get("spine")) or not source["spine"]
            or not isinstance(source.get("toc"), list) or not all(map(_valid_toc, source["toc"]))
            or not _valid_metadata(source.get("package_metadata", {}))):
        raise ManifestError("invalid source in merge record")
    name = source["basename"]
    if not name or name in {".", ".."} or "/" in name or "\\" in name or name in seen:
        raise ManifestError(f"invalid or duplicate source filename: {name}")
    seen.add(name)
    opf_dir = str(PurePosixPath(archive_path(source["opf_path"])).parent)
    ids = set()
    hrefs = set()
    for file in source["files"]:
        if (not isinstance(file, dict)
                or not all(isinstance(file.get(key), str) for key in ("id", "href", "media_type", "merged_href"))
                or not _strings(file.get("properties", [])) or file["id"] in ids):
            raise ManifestError(f"{name}: invalid file in merge record")
        ids.add(file["id"])
        hrefs.add(file["href"])
        resolve_path(opf_dir, file["href"])
        path = resolve_path("OEBPS", file["merged_href"])
        if has_member is not None and not has_member(path):
            raise ManifestError(f"{name}: manifest references missing merged resource {file['merged_href']}")
    if not ids.issuperset(source["spine"]):
        raise ManifestError(f"{name}: merge record spine references an unknown file")
    rewrites = source.get("rewrites", {})
    if not isinstance(rewrites, dict) or any(
        href not in hrefs or not isinstance(mapping, dict)
        or not all(isinstance(value, str) for value in mapping.values())
        for href, mapping in rewrites.items()
    ):
        raise ManifestError(f"{name}: invalid legacy reference rewrites")
    positions = source.get("reference_edits", {})
    if not isinstance(positions, dict):
        raise ManifestError(f"{name}: invalid reference edits")
    for href, edits in positions.items():
        if href not in hrefs or not isinstance(edits, list):
            raise ManifestError(f"{name}: invalid reference edits")
        previous = -1
        for edit in edits:
            if (not isinstance(edit, list) or len(edit) != 2 or not _depth(edit[0])
                    or edit[0] <= previous or not isinstance(edit[1], str)):
                raise ManifestError(f"{name}: invalid reference edits")
            previous = edit[0]


def require_manifest(data: bytes, has_member=None) -> dict:
    try:
        manifest = json.loads(data)
        if not isinstance(manifest, dict) or manifest.get("schema") != "epub-merge-tool/v1":
            raise ManifestError("unsupported epub-merge-tool manifest schema")
        if not isinstance(manifest.get("sources"), list) or not manifest["sources"]:
            raise ManifestError("merge record has no source volumes")
        if manifest.get("structure") not in ("volume", "flat"):
            raise ManifestError("invalid structure in merge record")
        seen = set()
        for source in manifest["sources"]:
            _validate_source(source, seen, has_member)
        return manifest
    except ManifestError:
        raise
    except (EpubMergeError, ValueError) as exc:
        raise ManifestError(f"invalid merge record: {exc}") from exc
