import type { TocEntry } from "./models.js";

type TocVolume = { title: string; href: string; entries: TocEntry[] };

export function collectionToc(
  volumes: TocVolume[],
  structure: "volume" | "flat",
): TocEntry[] {
  return volumes.flatMap(({ title, href, entries }) =>
    structure === "flat"
      ? entries.filter((entry) => entry.href).map((entry) => ({ ...entry, depth: 0 }))
      : [{ title, href }, ...entries.map((entry) => ({
          ...entry,
          depth: (entry.depth ?? 0) + 1,
        }))],
  );
}

export function tocDepth(entry: TocEntry, availableParents: number): number {
  return Math.max(0, Math.min(entry.depth ?? 0, availableParents));
}
