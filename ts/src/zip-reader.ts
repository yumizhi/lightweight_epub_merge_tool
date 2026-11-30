import { inflateSync, strFromU8 } from "fflate";
import { InvalidEpubError } from "./errors.js";

type Member = {
  offset: number;
  compressedSize: number;
  size: number;
  method: number;
  headerSize: number;
};

export type ZipIndex = ReturnType<typeof readDirectory>;
export type ZipReader<T> = {
  index: ZipIndex;
  get(name: string): T;
};

function invalid(): never {
  throw new InvalidEpubError("Invalid ZIP archive");
}

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function safeInteger(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) invalid();
  return Number(value);
}

const MAX_TAIL = 65_535 + 22 + 20;
const ZIP64_LIMIT = 0xffffffff;
const READ_WINDOW = 32 * 1024;

function endRecord(bytes: Uint8Array) {
  const data = view(bytes);
  for (let i = data.byteLength - 22; i >= 0; i--) {
    if (data.getUint32(i, true) !== 0x06054b50) continue;
    if (i + 22 + data.getUint16(i + 20, true) !== data.byteLength) continue;
    if (data.getUint16(i + 4, true) || data.getUint16(i + 6, true)) invalid();
    const zip64 = i >= 20 && data.getUint32(i - 20, true) === 0x07064b50;
    return {
      count: data.getUint16(i + 10, true),
      offset: data.getUint32(i + 16, true),
      size: data.getUint32(i + 12, true),
      zip64Offset: zip64 ? safeInteger(data.getBigUint64(i - 12, true)) : undefined,
    };
  }
  return invalid();
}

function zip64Record(bytes: Uint8Array) {
  const data = view(bytes);
  if (
    data.byteLength !== 56 ||
    data.getUint32(0, true) !== 0x06064b50 ||
    data.getUint32(16, true) ||
    data.getUint32(20, true)
  ) invalid();
  return {
    count: safeInteger(data.getBigUint64(32, true)),
    size: safeInteger(data.getBigUint64(40, true)),
    offset: safeInteger(data.getBigUint64(48, true)),
  };
}

function readDirectory(bytes: Uint8Array, count: number, archiveSize: number) {
  const data = view(bytes);
  const members = new Map<string, Member>();
  let offset = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > data.byteLength || data.getUint32(offset, true) !== 0x02014b50)
      invalid();
    const flags = data.getUint16(offset + 8, true);
    const method = data.getUint16(offset + 10, true);
    let compressedSize = data.getUint32(offset + 20, true);
    let size = data.getUint32(offset + 24, true);
    const nameStart = offset + 46;
    const extraStart = nameStart + data.getUint16(offset + 28, true);
    const extraEnd = extraStart + data.getUint16(offset + 30, true);
    const next = extraEnd + data.getUint16(offset + 32, true);
    let local = data.getUint32(offset + 42, true);
    if (next > data.byteLength) invalid();
    const name = strFromU8(bytes.subarray(nameStart, extraStart), !(flags & 0x800));
    if ([size, compressedSize, local].includes(ZIP64_LIMIT)) {
      let extra = extraStart;
      while (extra + 4 <= extraEnd) {
        const tag = data.getUint16(extra, true);
        const end = extra + 4 + data.getUint16(extra + 2, true);
        if (end > extraEnd) invalid();
        if (tag === 1) {
          let cursor = extra + 4;
          const read = () => {
            if (cursor + 8 > end) invalid();
            const value = safeInteger(data.getBigUint64(cursor, true));
            cursor += 8;
            return value;
          };
          if (size === ZIP64_LIMIT) size = read();
          if (compressedSize === ZIP64_LIMIT) compressedSize = read();
          if (local === ZIP64_LIMIT) local = read();
          break;
        }
        extra = end;
      }
      if (extra + 4 > extraEnd) invalid();
    }
    if (flags & 1 || local + 30 > archiveSize || compressedSize > archiveSize)
      invalid();
    if (members.has(name))
      throw new InvalidEpubError(`Duplicate ZIP entry: ${name}`);
    members.set(name, { offset: local, compressedSize, size, method, headerSize: 30 + extraEnd - nameStart });
    offset = next;
  }
  return members;
}

function memberStart(header: Uint8Array, member: Member) {
  const data = view(header);
  if (data.byteLength !== 30 || data.getUint32(0, true) !== 0x04034b50) invalid();
  return member.offset + 30 + data.getUint16(26, true) + data.getUint16(28, true);
}

function unpack<T extends ArrayBufferLike>(bytes: Uint8Array<T>, member: Member): Uint8Array<T | ArrayBuffer> {
  if (bytes.byteLength !== member.compressedSize) invalid();
  if (member.method === 0) {
    if (member.size !== member.compressedSize) invalid();
    return bytes;
  }
  if (member.method === 8) {
    const inflated = inflateSync(bytes, { out: new Uint8Array(member.size) });
    if (inflated.byteLength !== member.size) invalid();
    return inflated;
  }
  throw new InvalidEpubError(`Unsupported ZIP compression method: ${member.method}`);
}

export function openZip(bytes: Uint8Array): ZipReader<Uint8Array | undefined> {
  const end = endRecord(bytes.subarray(Math.max(0, bytes.length - MAX_TAIL)));
  const { offset, size, count } = end.zip64Offset === undefined
    ? end
    : zip64Record(bytes.subarray(end.zip64Offset, end.zip64Offset + 56));
  if (offset + size > bytes.length) invalid();
  const index = readDirectory(bytes.subarray(offset, offset + size), count, bytes.length);
  return {
    index,
    get(name) {
      const member = index.get(name);
      if (!member) return;
      const start = memberStart(bytes.subarray(member.offset, member.offset + 30), member);
      const payload = bytes.subarray(start, start + member.compressedSize);
      return unpack(member.method === 0 ? new Uint8Array(payload) : payload, member);
    },
  };
}

export async function openZipBlob(
  blob: Blob,
  index?: ZipIndex,
): Promise<ZipReader<Promise<Uint8Array<ArrayBuffer> | undefined>>> {
  const range = async (offset: number, size: number) => {
    if (offset < 0 || offset + size > blob.size) invalid();
    return new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer());
  };
  let window: { offset: number; bytes: Uint8Array<ArrayBuffer> } | undefined;
  if (!index) {
    const start = Math.max(0, blob.size - MAX_TAIL);
    const tail = await range(start, blob.size - start);
    if (start === 0) window = { offset: 0, bytes: tail };
    const end = endRecord(tail);
    const { offset, size, count } = end.zip64Offset === undefined
      ? end
      : zip64Record(await range(end.zip64Offset, 56));
    if (offset + size > blob.size) invalid();
    const directory = offset >= start
      ? tail.subarray(offset - start, offset - start + size)
      : await range(offset, size);
    index = readDirectory(directory, count, blob.size);
  }
  const members = index;
  return {
    index: members,
    async get(name) {
      const member = members.get(name);
      if (!member) return;
      if (member.compressedSize > READ_WINDOW / 2) {
        // Local and central extras can differ. Use the central header length
        // as a read hint, then trust the local header for the actual offset.
        const length = Math.min(blob.size - member.offset, member.headerSize + member.compressedSize);
        const entry = await range(member.offset, length);
        const start = memberStart(entry.subarray(0, 30), member) - member.offset;
        const end = start + member.compressedSize;
        return unpack(end <= entry.length
          ? entry.subarray(start, end)
          : await range(member.offset + start, member.compressedSize), member);
      }
      if (!window || member.offset < window.offset || member.offset + 30 > window.offset + window.bytes.length) {
        const length = Math.min(blob.size - member.offset, READ_WINDOW);
        window = { offset: member.offset, bytes: await range(member.offset, length) };
      }
      const header = member.offset - window.offset;
      const start = memberStart(window.bytes.subarray(header, header + 30), member) - window.offset;
      const end = start + member.compressedSize;
      if (end > window.bytes.length)
        return unpack(await range(window.offset + start, member.compressedSize), member);
      const payload = window.bytes.subarray(start, end);
      return unpack(member.method === 0 ? payload.slice() : payload, member);
    },
  };
}
