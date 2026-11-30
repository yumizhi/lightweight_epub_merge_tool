import { readSummary, readSummaryAsync } from "./epub-io.js";
import { MERGE_MANIFEST_PATH, requireMergeManifest } from "./merge-record.js";
import type { BookSummary, TocEntry } from "./models.js";
import { openZip, openZipBlob } from "./zip-reader.js";

export interface InspectReport {
  tool_generated: boolean;
  schema?: string;
  structure: string;
  title: string;
  language: string;
  creators: string[];
  version: string;
  opf_path: string;
  resources: number;
  resource_items: Array<{ href: string; media_type: string }>;
  spine: string[];
  toc: TocEntry[];
  sources: string[];
}

export function inspectEpub(input: Uint8Array): InspectReport {
  const archive = openZip(input);
  return inspectSummary(readSummary("book.epub", archive), archive.get(MERGE_MANIFEST_PATH), archive.index);
}

export async function inspectEpubFile(input: Blob): Promise<InspectReport> {
  const archive = await openZipBlob(input);
  return inspectSummary(await readSummaryAsync("book.epub", archive), await archive.get(MERGE_MANIFEST_PATH), archive.index);
}

export function inspectSummary(book: BookSummary, record: Uint8Array | undefined, archive: ReadonlyMap<string, unknown>): InspectReport {
  const manifest = record ? requireMergeManifest(record, (path) => archive.has(path)) : undefined;
  return {
    tool_generated: !!manifest,
    schema: manifest?.schema,
    structure: manifest?.structure ?? "original",
    title: book.title,
    language: book.language,
    creators: book.creators,
    version: book.version,
    opf_path: book.opfPath,
    resources: book.manifestItems.length,
    resource_items: book.manifestItems.map((item) => ({ href: item.href, media_type: item.mediaType })),
    spine: book.spineIds.map((id) => book.itemsById.get(id)!.href),
    toc: book.toc,
    sources: manifest?.sources.map((source) => source.basename) ?? [],
  };
}
