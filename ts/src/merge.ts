import { EpubMergeError } from "./errors.js";
import {
  baseZipEntries,
  buildFlatNav,
  buildOpf,
  readSummary,
  readSummaryAsync,
} from "./epub-io.js";
import type {
  InputFile,
  ManifestItem,
  MergeOptions,
  MergeResult,
  TocEntry,
  BookSummary,
  BlobInput,
  BlobResult,
  ExecutionOptions,
} from "./models.js";
import { safeBasename, sha256, utf8Encode } from "./utils.js";
import { createZipOutput, joinChunks, resourceCompression, type ZipEntry, type ZipSink } from "./zip.js";
import { openZip, openZipBlob, type ZipIndex } from "./zip-reader.js";
import { MERGE_MANIFEST_PATH, type RecordedSource, type RecordedFile, type ReferenceEdit } from "./merge-record.js";
import { collectionToc } from "./toc.js";
import {
  encodePath,
  resolvePath,
  remapReference,
  rewriteReferences,
} from "./resources.js";
import { filenameOrderKey, orderKey, sortByOrderKey } from "./ordering.js";

const IMAGE_FONT_TYPES = new Set([
  "font/ttf",
  "font/otf",
  "font/woff",
  "font/woff2",
  "application/font-sfnt",
  "application/font-woff",
  "application/vnd.ms-opentype",
  "application/x-font-ttf",
  "application/x-font-opentype",
  "application/x-font-truetype",
]);

type MergeStep =
  | { type: "summary"; index: number }
  | { type: "resource"; index: number; path: string }
  | { type: "digest"; data: Uint8Array }
  | { type: "write"; entry: ZipEntry };

type StepResult = BookSummary | Uint8Array | string | undefined;

export type PreparedBook = { index: ZipIndex; summary: BookSummary };

type MergeExecution = ExecutionOptions & {
  prepared?: ReadonlyMap<Blob, PreparedBook>;
  digest?: (data: Uint8Array) => string | Promise<string>;
};

export function mergeEpubs(
  outputName: string,
  inputs: InputFile[],
  options: MergeOptions = {},
): MergeResult {
  const output = createZipOutput();
  const archives = new Map<number, ReturnType<typeof openZip>>();
  const archive = (index: number) => {
    const reader = archives.get(index) ?? openZip(inputs[index].data);
    archives.set(index, reader);
    return reader;
  };
  const job = mergeEntries(outputName, inputs.map((input) => input.name), options);
  let next = job.next();
  while (!next.done) {
    const step = next.value;
    let result: StepResult;
    if (step.type === "summary") result = readSummary(inputs[step.index].name, archive(step.index));
    if (step.type === "resource") result = archive(step.index).get(step.path);
    if (step.type === "digest") result = sha256(step.data);
    if (step.type === "write") output.add(step.entry);
    next = job.next(result);
  }
  return { name: outputName, data: joinChunks(output.finish()) };
}

async function platformDigest(data: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) return sha256(data);
  // Archive readers return owned ArrayBuffers. Keep the general Uint8Array API.
  const bytes = data.buffer instanceof ArrayBuffer ? (data as Uint8Array<ArrayBuffer>) : data.slice();
  const result = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(result, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function mergeEpubFiles(
  outputName: string,
  inputs: BlobInput[],
  options: MergeOptions = {},
  execution: MergeExecution = {},
): Promise<BlobResult> {
  const chunks = await mergeFiles(outputName, inputs, options, execution);
  return { name: outputName, blob: new Blob(chunks, { type: "application/epub+zip" }) };
}

export async function mergeEpubTo(
  outputName: string,
  inputs: BlobInput[],
  options: MergeOptions,
  sink: ZipSink,
  execution: MergeExecution = {},
): Promise<void> {
  await mergeFiles(outputName, inputs, options, execution, sink);
}

async function mergeFiles(
  outputName: string,
  inputs: BlobInput[],
  options: MergeOptions,
  execution: MergeExecution,
  sink?: ZipSink,
) {
  const output = createZipOutput();
  const archives = new Map<number, Awaited<ReturnType<typeof openZipBlob>>>();
  const archive = async (index: number) => {
    const blob = inputs[index].file;
    const reader = archives.get(index) ?? await openZipBlob(blob, execution.prepared?.get(blob)?.index);
    archives.set(index, reader);
    return reader;
  };
  const digest = execution.digest ?? platformDigest;
  const job = mergeEntries(outputName, inputs.map((input) => input.name), options, execution);
  let next = job.next();
  while (!next.done) {
    execution.signal?.throwIfAborted();
    const step = next.value;
    let result: StepResult;
    if (step.type === "summary") {
      const file = inputs[step.index];
      result = execution.prepared?.get(file.file)?.summary
        ?? await readSummaryAsync(file.name, await archive(step.index));
    }
    if (step.type === "resource") result = await (await archive(step.index)).get(step.path);
    if (step.type === "digest") result = await digest(step.data);
    if (step.type === "write") {
      output.add(step.entry);
      if (sink) await sink(output.drain());
    }
    execution.signal?.throwIfAborted();
    next = job.next(result);
  }
  const chunks = output.finish();
  if (sink) await sink(chunks);
  return chunks;
}

interface PlannedResource {
  item: ManifestItem;
  sourcePath: string;
  targetHref: string;
}
function planSource(source: BookSummary, index: number) {
  const resources: PlannedResource[] = source.manifestItems
    .filter((item) => item.mediaType !== "application/x-dtbncx+xml")
    .map((item) => {
      const sourcePath = resolvePath(source.opfDir, item.href);
      const targetHref = encodePath(`v${index + 1}/${sourcePath}`);
      return { item, sourcePath, targetHref } satisfies PlannedResource;
    });
  return {
    resources,
    paths: new Map(
      resources.map((resource) => [resource.sourcePath, resource.targetHref]),
    ),
  };
}
function* readResource(index: number, name: string, path: string): Generator<MergeStep, Uint8Array, StepResult> {
  const result = yield { type: "resource", index, path };
  if (!(result instanceof Uint8Array))
    throw new EpubMergeError(`${name}: missing resource ${path}`);
  return result;
}

function* writeEntries(entries: Iterable<ZipEntry>): Generator<MergeStep, void, StepResult> {
  for (const entry of entries) yield { type: "write", entry };
}

function rewriteDocument(data: Uint8Array, resource: PlannedResource, paths: Map<string, string>) {
  const edits: ReferenceEdit[] = [];
  const rewrites: Record<string, string> = Object.create(null);
  const destination = decodeURIComponent(resource.targetHref);
  let position = 0;
  const result = rewriteReferences(data, resource.item.mediaType, (href) => {
    const next = remapReference(href, resource.sourcePath, destination, paths);
    if (next !== href) {
      edits.push([position, href]);
      rewrites[href] = next;
    }
    position++;
    return next;
  });
  return { data: result, edits, rewrites };
}

function* mergeEntries(
  outputName: string,
  names: string[],
  options: MergeOptions,
  execution: ExecutionOptions = {},
): Generator<MergeStep, void, StepResult> {
  const structure = options.structure ?? "volume";
  if (structure !== "volume" && structure !== "flat")
    throw new EpubMergeError("structure must be 'volume' or 'flat'");
  if (!names.length)
    throw new EpubMergeError("At least one input EPUB is required");

  rejectDuplicateBasenames(names.map((name) => ({ name })));
  const summaries = new Map<number, BookSummary>();
  let order = names.map((_, index) => index);
  if (!options.inputOrder && names.length > 1) {
    const keys = [];
    for (const index of order) {
      const name = safeBasename(names[index]);
      let key = filenameOrderKey(name);
      if (!key) {
        execution.onProgress?.({ phase: "reading", completed: index, total: names.length, file: names[index] });
        const summary = (yield { type: "summary", index }) as BookSummary;
        summaries.set(index, summary);
        key = orderKey(summary);
      }
      keys.push({ name, key, value: index });
    }
    order = sortByOrderKey(keys);
  }

  const title = options.title ?? outputName.replace(/\.epub$/i, "");
  yield* writeEntries(baseZipEntries());
  const outputItems: ManifestItem[] = [];
  const spineIds: string[] = [];
  const resourcePool = new Map<string, string>();
  const manifestHrefIds = new Map<string, string>();
  const written = new Set<string>();
  const volumeToc: Array<{ title: string; href: string; entries: TocEntry[] }> =
    [];
  const manifestSources: RecordedSource[] = [];
  let firstHref = "#";
  let hasCover = false;
  let language = "en";
  const creators = new Set<string>();
  const spineProperties: NonNullable<
    import("./models.js").PackageMetadata["spine"]
  > = [];
  let pageProgressionDirection: string | undefined;

  for (const [sourceIndex, inputIndex] of order.entries()) {
    execution.onProgress?.({
      phase: "reading",
      completed: sourceIndex,
      total: order.length,
      file: names[inputIndex],
    });
    const source = summaries.get(inputIndex) ?? ((yield { type: "summary", index: inputIndex }) as BookSummary);
    const plan = planSource(source, sourceIndex);
    const hrefMap = plan.paths;
    let completed = 0;
    const progress = () =>
      execution.onProgress?.({
        phase: "resources",
        completed,
        total: plan.resources.length,
        file: source.basename,
      });
    if (sourceIndex === 0) {
      language = source.language;
      pageProgressionDirection =
        source.packageMetadata?.pageProgressionDirection;
    }
    spineProperties.push(
      ...source.spineIds.map(
        (_, index) => source.packageMetadata?.spine?.[index] ?? {},
      ),
    );
    for (const creator of source.creators) creators.add(creator);
    const idMap = new Map<string, string>();
    const fileRecords: RecordedFile[] = [];
    const rewrites: Record<string, Record<string, string>> = Object.create(null);
    const referenceEdits: Record<string, ReferenceEdit[]> = Object.create(null);

    // Binary resources cannot contain local references. Resolve their pooling
    // before processing documents, and write each unique resource immediately.
    for (const resource of plan.resources) {
      const item = resource.item;
      let finalHref = resource.targetHref;
      if (canPool(item.mediaType)) {
        const data = yield* readResource(inputIndex, source.basename, resource.sourcePath);
        const digest = yield { type: "digest", data };
        const key = `${item.mediaType.toLowerCase()}:${digest}`;
        finalHref = resourcePool.get(key) ?? finalHref;
        resourcePool.set(key, finalHref);
        hrefMap.set(resource.sourcePath, finalHref);
        const name = `OEBPS/${decodeURIComponent(finalHref)}`;
        if (finalHref === resource.targetHref && !written.has(name)) {
          written.add(name);
          yield { type: "write", entry: { name, data, level: resourceCompression(item.mediaType) } };
        }
        completed++;
        progress();
      }
      const newId = `s${sourceIndex}_${item.id}`;
      let ownerId = manifestHrefIds.get(finalHref);
      if (!ownerId) {
        ownerId = newId;
        manifestHrefIds.set(finalHref, ownerId);
        const properties = item.properties.filter(
          (p) => p !== "nav" && (p !== "cover-image" || !hasCover),
        );
        if (properties.includes("cover-image")) hasCover = true;
        outputItems.push({
          id: ownerId,
          href: finalHref,
          mediaType: item.mediaType,
          properties,
        });
      }
      if (!hasCover && item.properties.includes("cover-image")) {
        outputItems
          .find((output) => output.id === ownerId)!
          .properties.push("cover-image");
        hasCover = true;
      }
      idMap.set(item.id, ownerId);
      fileRecords.push({
        id: item.id,
        href: item.href,
        media_type: item.mediaType,
        properties: item.properties,
        merged_href: finalHref,
      });
    }

    for (const resource of plan.resources) {
      const item = resource.item;
      if (canPool(item.mediaType)) continue;
      const original = yield* readResource(inputIndex, source.basename, resource.sourcePath);
      const { data, edits, rewrites: mapping } = rewriteDocument(original, resource, hrefMap);
      if (edits.length) {
        rewrites[item.href] = mapping;
        referenceEdits[item.href] = edits;
      }
      yield { type: "write", entry: {
        name: `OEBPS/${decodeURIComponent(resource.targetHref)}`,
        data,
        level: resourceCompression(item.mediaType),
      } };
      completed++;
      progress();
    }

    for (const id of source.spineIds) spineIds.push(idMap.get(id)!);
    const remapped = source.toc.map((entry) => ({
      ...entry,
      href: remapReference(
        entry.href,
        source.opfPath,
        "nav-merged.xhtml",
        hrefMap,
      ),
    }));
    if (firstHref === "#")
      firstHref = remapped.find((entry) => entry.href)?.href ?? "#";
    volumeToc.push({
      title: source.title,
      href: remapped.find((entry) => entry.href)?.href ?? "#",
      entries: remapped,
    });
    manifestSources.push({
      basename: source.basename,
      title: source.title,
      language: source.language,
      creators: source.creators,
      opf_path: source.opfPath,
      package_metadata: source.packageMetadata,
      files: fileRecords,
      spine: source.spineIds,
      toc: source.toc,
      rewrites,
      ...(Object.keys(referenceEdits).length ? { reference_edits: referenceEdits } : {}),
    });
  }

  execution.onProgress?.({
    phase: "writing",
    completed: order.length,
    total: order.length,
  });
  yield* writeEntries([{
    name: "OEBPS/nav-merged.xhtml",
    data: buildFlatNav(title, firstHref, collectionToc(volumeToc, structure)),
  },
  {
    name: "OEBPS/content.opf",
    data: buildOpf(
      title,
      language,
      [...creators],
      outputItems,
      spineIds,
      "nav-merged.xhtml",
      { spine: spineProperties, pageProgressionDirection },
    ),
  }, {
    name: MERGE_MANIFEST_PATH,
    data: utf8Encode(
      JSON.stringify(
        {
          schema: "epub-merge-tool/v1",
          tool_version: "1.2.0",
          structure,
          title,
          language: language,
          sources: manifestSources,
        },
        null,
        2,
      ),
    ),
  }]);
}

function rejectDuplicateBasenames(inputs: Array<{ name: string }>): void {
  const seen = new Set<string>();
  for (const input of inputs) {
    const basename = safeBasename(input.name);
    if (seen.has(basename))
      throw new EpubMergeError(`Duplicate source basename: ${basename}`);
    seen.add(basename);
  }
}

function canPool(mediaType: string): boolean {
  const normalized = mediaType.toLowerCase();
  return (
    (normalized.startsWith("image/") && normalized !== "image/svg+xml") ||
    IMAGE_FONT_TYPES.has(normalized)
  );
}
