import { ManifestError } from "./errors.js";
import { baseZipEntries, buildOpf, buildFlatNav } from "./epub-io.js";
import {
  MERGE_MANIFEST_PATH,
  requireMergeManifest,
  type RecordedFile,
  type RecordedSource,
} from "./merge-record.js";
import type { SplitResult, ManifestItem, BlobResult, ExecutionOptions } from "./models.js";
import { archivePath, resolvePath, rewriteReferences } from "./resources.js";
import { dirnamePosix } from "./utils.js";
import { createZipOutput, resourceCompression, writeZip, type ZipEntry, type ZipSink } from "./zip.js";
import { openZip, openZipBlob } from "./zip-reader.js";

function readSources(data: Uint8Array | undefined, archive: ReadonlyMap<string, unknown>) {
  if (!data)
    throw new ManifestError(
      "This EPUB has no merge record. Split requires a book merged with this tool.",
    );
  return requireMergeManifest(data, (path) => archive.has(path)).sources;
}

function planVolume(source: RecordedSource) {
  const items: ManifestItem[] = source.files.map((file) => ({
    id: file.id,
    href: file.href,
    mediaType: file.media_type,
    properties: (file.properties ?? []).filter((p) => p !== "nav"),
  }));
  const opfPath = archivePath(source.opf_path);
  const opfDir = dirnamePosix(opfPath);
  const paths = new Set(items.map(({ href }) => resolvePath(opfDir, href)));
  let navHref = "epub-toolkit-nav.xhtml";
  while (paths.has(resolvePath(opfDir, navHref))) navHref = "_" + navHref;
  const entries: ZipEntry[] = [
    ...baseZipEntries(opfPath),
    {
      name: resolvePath(opfDir, navHref),
      data: buildFlatNav(source.title, source.toc[0]?.href ?? "#", source.toc),
    },
    {
      name: opfPath,
      data: buildOpf(
        source.title, source.language ?? "en", source.creators ?? [], items,
        source.spine, navHref, source.package_metadata ?? {},
      ),
    },
  ];
  return { opfDir, entries };
}

function restoreFile(
  data: Uint8Array | undefined,
  file: RecordedFile,
  source: RecordedSource,
  opfDir: string,
): ZipEntry {
  if (!data)
    throw new ManifestError(`${source.basename}: missing merged resource ${file.merged_href}`);
  const edits = source.reference_edits && Object.hasOwn(source.reference_edits, file.href)
    ? source.reference_edits[file.href]
    : undefined;
  if (edits?.length) {
    let position = 0;
    let edit = 0;
    data = rewriteReferences(data, file.media_type, (href) => {
      const current = position++;
      return edits[edit]?.[0] === current ? edits[edit++][1] : href;
    });
    if (edit !== edits.length)
      throw new ManifestError(`${source.basename}: cannot restore references in ${file.href}`);
  } else {
    const legacy = Object.entries(source.rewrites?.[file.href] ?? {});
    if (legacy.length) {
      const reverse = new Map(legacy.map(([original, next]) => [next, original]));
      data = rewriteReferences(data, file.media_type, (href) => reverse.get(href) ?? href);
    }
  }
  return { name: resolvePath(opfDir, file.href), data, level: resourceCompression(file.media_type) };
}

export function splitEpub(input: Uint8Array): SplitResult[] {
  const archive = openZip(input);
  const sources = readSources(archive.get(MERGE_MANIFEST_PATH), archive.index);
  function* entries(source: RecordedSource) {
    const plan = planVolume(source);
    yield* plan.entries;
    for (const file of source.files)
      yield restoreFile(archive.get(resolvePath("OEBPS", file.merged_href)), file, source, plan.opfDir);
  }
  return sources.map((source) => ({ name: source.basename, data: writeZip(entries(source)) }));
}

type VolumeConsumer = (
  name: string,
  write: (sink?: ZipSink) => Promise<Uint8Array<ArrayBuffer>[]>,
) => Promise<void>;

export async function splitEpubFile(input: Blob, execution: ExecutionOptions = {}): Promise<BlobResult[]> {
  const results: BlobResult[] = [];
  await splitEpubTo(input, async (name, write) => {
    results.push({ name, blob: new Blob(await write(), { type: "application/epub+zip" }) });
  }, execution);
  return results;
}

const yieldToHost = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export async function splitEpubTo(
  input: Blob,
  consumeVolume: VolumeConsumer,
  execution: ExecutionOptions = {},
): Promise<void> {
  execution.signal?.throwIfAborted();
  const archive = await openZipBlob(input);
  const sources = readSources(await archive.get(MERGE_MANIFEST_PATH), archive.index);
  for (const [index, source] of sources.entries()) {
    execution.signal?.throwIfAborted();
    await consumeVolume(source.basename, async (sink) => {
      const { opfDir, entries } = planVolume(source);
      const writer = createZipOutput();
      for (const entry of entries) writer.add(entry);
      let lastYield = performance.now();
      for (const file of source.files) {
        execution.signal?.throwIfAborted();
        const data = await archive.get(resolvePath("OEBPS", file.merged_href));
        execution.signal?.throwIfAborted();
        writer.add(restoreFile(data, file, source, opfDir));
        if (sink) await sink(writer.drain());
        if (execution.signal && performance.now() - lastYield >= 16) {
          await yieldToHost();
          lastYield = performance.now();
        }
      }
      execution.signal?.throwIfAborted();
      const chunks = writer.finish();
      if (sink) await sink(chunks);
      return chunks;
    });
    execution.onProgress?.({
      phase: "restoring", completed: index + 1, total: sources.length, file: source.basename,
    });
    if (execution.signal && index + 1 < sources.length) await yieldToHost();
  }
}
