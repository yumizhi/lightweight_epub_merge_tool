from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path


@dataclass(frozen=True)
class TocEntry:
    title: str
    href: str
    depth: int = 0


@dataclass(frozen=True)
class ManifestItem:
    item_id: str
    href: str
    media_type: str
    properties: tuple[str, ...] = ()


@dataclass(frozen=True)
class BookSummary:
    path: Path
    basename: str
    opf_path: str
    opf_dir: str
    title: str
    language: str
    creators: tuple[str, ...]
    manifest_items: tuple[ManifestItem, ...]
    spine_ids: tuple[str, ...]
    toc: tuple[TocEntry, ...]
    package_metadata: dict = field(default_factory=dict)
    items_by_id: dict[str, ManifestItem] = field(default_factory=dict, repr=False)

    def item_by_id(self, item_id: str) -> ManifestItem:
        return self.items_by_id[item_id]



@dataclass(frozen=True)
class SourceBook(BookSummary):
    sha256: str = ""
    item_data: dict[str, bytes] = field(default_factory=dict, repr=False)
