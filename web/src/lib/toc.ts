import type { TocEntry } from "../../../ts/src/models.js";
import type { BookFile } from "../hooks/useWorkspace";

import { collectionToc, tocDepth } from "../../../ts/src/toc.js";

export function previewContents(books: BookFile[], structure: "volume" | "flat"): TocEntry[] {
  return collectionToc(books.flatMap((book) =>
    book.status === "ready" && book.summary
      ? [{ title: book.summary.title, href: "", entries: book.summary.toc }]
      : [],
  ), structure);
}
export type TocNode = TocEntry & { key: number; children: TocNode[] };
export function contentsTree(entries: TocEntry[]): TocNode[] {
  const roots: TocNode[] = [],
    parents: TocNode[] = [];
  entries.forEach((entry, key) => {
    // Match the navigation writer's handling of skipped hierarchy levels.
    const depth = tocDepth(entry, parents.length);
    const node = { ...entry, key, children: [] };
    (depth ? parents[depth - 1].children : roots).push(node);
    parents[depth] = node;
    parents.length = depth + 1;
  });
  return roots;
}
