import { OrderingError } from "./errors.js";
import type { BookSummary } from "./models.js";

const SPECIAL_MARKERS = [
  "bd",
  "blu-ray",
  "bluray",
  "特典",
  "特装",
  "限定",
  "another",
];
const CHINESE_DIGITS = new Map<string, number>([
  ["零", 0],
  ["〇", 0],
  ["一", 1],
  ["二", 2],
  ["三", 3],
  ["四", 4],
  ["五", 5],
  ["六", 6],
  ["七", 7],
  ["八", 8],
  ["九", 9],
]);

export function sortSources<T extends Pick<BookSummary, "basename" | "title" | "toc">>(sources: T[]): T[] {
  return sortByOrderKey(sources.map((source) => ({
    key: orderKey(source), name: source.basename, value: source,
  })));
}

export function sortByOrderKey<T>(keyed: { key?: number[]; name: string; value: T }[]): T[] {
  const seen = new Map<string, string>();
  for (const { key, name } of keyed) {
    if (!key) throw new OrderingError(`Could not determine input order for '${name}'`);
    const serialized = key.join(".");
    const other = seen.get(serialized);
    if (other)
      throw new OrderingError(`Ambiguous input order: '${name}' and '${other}' share order key (${key.join(",")})`);
    seen.set(serialized, name);
  }
  return [...keyed].sort((a, b) => compareKey(a.key!, b.key!)).map(({ value }) => value);
}

export function filenameOrderKey(basename: string): number[] | undefined {
  const filename = basename.replace(/\.epub$/i, "");
  const numbers = [...numberList(filename), ...chineseOrdinals(filename)];
  return decimalKey(filename) ?? specialKey(filename) ?? (numbers.length ? numbers : undefined);
}

export function orderKey(
  source: Pick<BookSummary, "basename" | "title" | "toc">,
): number[] {
  const key = filenameOrderKey(source.basename);
  if (key) return key;
  for (const text of [source.title, source.toc[0]?.title ?? ""]) {
    const numbers = [...numberList(text), ...chineseOrdinals(text)];
    if (numbers.length) return numbers;
  }
  throw new OrderingError(
    `Could not determine input order for '${source.basename}'`,
  );
}

function compareKey(a: number[], b: number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const av = a[i] ?? -1;
    const bv = b[i] ?? -1;
    if (av !== bv) return av - bv;
  }
  return 0;
}

function decimalKey(text: string): number[] | undefined {
  const match = text.match(/(\d+)\.(\d+)/);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2].padEnd(6, "0").slice(0, 6))];
}

function specialKey(text: string): number[] | undefined {
  const lowered = text.toLowerCase();
  if (!SPECIAL_MARKERS.some((marker) => lowered.includes(marker)))
    return undefined;
  const values = [...numberList(text), ...chineseOrdinals(text)].sort(
    (a, b) => a - b,
  );
  if (!values.length) return undefined;
  return [10_000, ...values];
}

function numberList(text: string): number[] {
  return [...text.matchAll(/\d+/g)].map((match) => Number(match[0]));
}

function chineseOrdinals(text: string): number[] {
  return [...text.matchAll(/第([一二三四五六七八九十〇零]+)/g)]
    .map((match) => parseChineseNumber(match[1]))
    .filter((value): value is number => value !== undefined);
}

function parseChineseNumber(text: string): number | undefined {
  if (text === "十") return 10;
  if (text.includes("十")) {
    const [left, right = ""] = text.split("十");
    const tens = left ? CHINESE_DIGITS.get(left) : 1;
    const ones = right ? CHINESE_DIGITS.get(right) : 0;
    if (tens === undefined || ones === undefined) return undefined;
    return tens * 10 + ones;
  }
  let total = 0;
  for (const char of text) {
    const digit = CHINESE_DIGITS.get(char);
    if (digit === undefined) return undefined;
    total = total * 10 + digit;
  }
  return total;
}
