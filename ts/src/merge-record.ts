import { ManifestError } from "./errors.js";
import type { PackageMetadata, TocEntry } from "./models.js";
import { archivePath, resolvePath } from "./resources.js";
import { dirnamePosix, safeBasename, utf8Decode } from "./utils.js";

export const MERGE_MANIFEST_PATH = "META-INF/epub-merge-tool.json";

export type RecordedFile = {
  id: string;
  href: string;
  media_type: string;
  properties?: string[];
  merged_href: string;
};

export type ReferenceEdit = [position: number, original: string];

export type RecordedSource = {
  basename: string;
  title: string;
  language?: string;
  creators?: string[];
  opf_path: string;
  package_metadata?: PackageMetadata;
  files: RecordedFile[];
  spine: string[];
  toc: TocEntry[];
  rewrites?: Record<string, Record<string, string>>;
  reference_edits?: Record<string, ReferenceEdit[]>;
};

export type MergeRecord = {
  schema: "epub-merge-tool/v1";
  structure: "volume" | "flat";
  sources: RecordedSource[];
};

type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): value is string => typeof value === "string";
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(string);
const depth = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function packageMetadata(value: unknown) {
  if (value === undefined) return true;
  return object(value) &&
    ["identifier", "publisher", "description", "rights", "date", "pageProgressionDirection"]
      .every((key) => value[key] == null || string(value[key])) &&
    (value.subjects === undefined || strings(value.subjects)) &&
    (value.spine === undefined || Array.isArray(value.spine) &&
      value.spine.every((item: unknown) => object(item) &&
        ["linear", "properties"].every((key) => item[key] == null || string(item[key]))));
}

function validateSource(value: unknown, seen: Set<string>, has?: (path: string) => boolean) {
  if (
    !object(value) || !string(value.basename) || !string(value.title) ||
    value.language !== undefined && !string(value.language) ||
    value.creators !== undefined && !strings(value.creators) ||
    !string(value.opf_path) || !Array.isArray(value.files) ||
    !strings(value.spine) || !value.spine.length || !Array.isArray(value.toc) ||
    !value.toc.every((entry: unknown) => object(entry) && string(entry.title) &&
      string(entry.href) && (entry.depth === undefined || depth(entry.depth))) ||
    !packageMetadata(value.package_metadata)
  ) throw new ManifestError("invalid source in merge record");
  if (safeBasename(value.basename) !== value.basename || seen.has(value.basename))
    throw new ManifestError(`invalid or duplicate source filename: ${value.basename}`);
  seen.add(value.basename);
  const opfDir = dirnamePosix(archivePath(value.opf_path));
  const ids = new Set<string>();
  const hrefs = new Set<string>();
  for (const file of value.files) {
    if (!object(file) || !string(file.id) || !string(file.href) ||
      !string(file.media_type) || !string(file.merged_href) ||
      file.properties !== undefined && !strings(file.properties) ||
      ids.has(file.id))
      throw new ManifestError(`${value.basename}: invalid file in merge record`);
    ids.add(file.id);
    hrefs.add(file.href);
    resolvePath(opfDir, file.href);
    const path = resolvePath("OEBPS", file.merged_href);
    if (has && !has(path))
      throw new ManifestError(`${value.basename}: manifest references missing merged resource ${file.merged_href}`);
  }
  if (!value.spine.every((id) => ids.has(id)))
    throw new ManifestError(`${value.basename}: merge record spine references an unknown file`);
  if (value.rewrites !== undefined && (!object(value.rewrites) ||
    !Object.entries(value.rewrites).every(([href, edits]) =>
      hrefs.has(href) && object(edits) && Object.values(edits).every(string))))
    throw new ManifestError(`${value.basename}: invalid legacy reference rewrites`);
  if (value.reference_edits !== undefined && (!object(value.reference_edits) ||
    !Object.entries(value.reference_edits).every(([href, edits]) => {
      if (!hrefs.has(href) || !Array.isArray(edits)) return false;
      let previous = -1;
      for (const edit of edits) {
        if (!Array.isArray(edit) || edit.length !== 2 || !depth(edit[0]) ||
          edit[0] <= previous || !string(edit[1])) return false;
        previous = edit[0];
      }
      return true;
    }))) throw new ManifestError(`${value.basename}: invalid reference edits`);
}

export function requireMergeManifest(
  data: Uint8Array,
  has?: (path: string) => boolean,
): MergeRecord {
  try {
    const parsed: unknown = JSON.parse(utf8Decode(data));
    if (!object(parsed) || parsed.schema !== "epub-merge-tool/v1")
      throw new ManifestError("unsupported epub-merge-tool manifest schema");
    if (!Array.isArray(parsed.sources) || !parsed.sources.length)
      throw new ManifestError("merge record has no source volumes");
    if (parsed.structure !== "volume" && parsed.structure !== "flat")
      throw new ManifestError("invalid structure in merge record");
    const seen = new Set<string>();
    for (const source of parsed.sources) validateSource(source, seen, has);
    return parsed as MergeRecord;
  } catch (error) {
    if (error instanceof ManifestError) throw error;
    throw new ManifestError(`invalid merge record: ${error instanceof Error ? error.message : String(error)}`);
  }
}
