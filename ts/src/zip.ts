import { deflateSync, unzipSync, Zip, ZipPassThrough } from "fflate";

export type ZipLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export type ZipSink = (chunks: Uint8Array<ArrayBuffer>[]) => Promise<void>;

export function resourceCompression(mediaType: string): ZipLevel {
  return /^(?:image\/(?:png|jpeg|gif|webp|avif)|font\/woff2)$/i.test(mediaType) ? 0 : 6;
}

export interface ZipEntry {
  name: string;
  data: Uint8Array;
  level?: ZipLevel;
}

export function readZip(
  data: Uint8Array,
  names?: Set<string>,
): Map<string, Uint8Array> {
  const raw = unzipSync(
    data,
    names ? { filter: (entry) => names.has(entry.name) } : {},
  );
  return new Map(Object.entries(raw));
}

// Each entry arrives as a complete buffer. Using one-shot Deflate keeps fflate's
// directory metadata from retaining a streaming compressor per finished member.
class DeflatedEntry extends ZipPassThrough {
  compression = 8;

  constructor(name: string, private readonly level: ZipLevel) {
    super(name);
  }

  process(data: Uint8Array<ArrayBuffer>, final: boolean) {
    this.ondata(null, deflateSync(data, { level: this.level }), final);
  }
}

// Entries are compressed as they arrive. Only output chunks and the current
// uncompressed member remain live; this is not compressed-data pass-through.
export function createZipOutput() {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let writtenBytes = 0;
  let error: Error | null = null;
  const zip = new Zip((failure, chunk) => {
    if (failure) error = failure;
    else {
      writtenBytes += chunk.byteLength;
      if (writtenBytes > 0xffffffff) error = new Error("Output exceeds the ZIP size limit");
      else chunks.push(chunk as Uint8Array<ArrayBuffer>);
    }
  });
  const names = new Set<string>();
  return {
    add(entry: ZipEntry) {
      if (names.has(entry.name))
        throw new Error(`Duplicate ZIP entry: ${entry.name}`);
      if (names.size >= 0xffff || entry.data.byteLength > 0xffffffff)
        throw new Error("Output exceeds the ZIP entry limit");
      names.add(entry.name);
      const stream =
        entry.level === 0
          ? new ZipPassThrough(entry.name)
          : new DeflatedEntry(entry.name, entry.level ?? 6);
      zip.add(stream);
      stream.push(entry.data, true);
      if (error) throw error;
    },
    drain() {
      return chunks.splice(0);
    },
    finish() {
      zip.end();
      if (error) throw error;
      return chunks;
    },
  };
}
export function joinChunks(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(
    chunks.reduce((size, chunk) => size + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}
export function writeZip(entries: Iterable<ZipEntry>): Uint8Array {
  const writer = createZipOutput();
  for (const entry of entries) writer.add(entry);
  return joinChunks(writer.finish());
}

export async function archiveFiles(
  files: import("./models.js").BlobInput[],
  onProgress?: (progress: import("./models.js").ProcessingProgress) => void,
): Promise<Blob> {
  const writer = createZipOutput();
  for (const [index, file] of files.entries()) {
    writer.add({
      name: file.name,
      data: new Uint8Array(await file.file.arrayBuffer()),
      level: 0,
    });
    onProgress?.({
      phase: "packing",
      completed: index + 1,
      total: files.length,
      file: file.name,
    });
  }
  return new Blob(writer.finish(), { type: "application/zip" });
}
