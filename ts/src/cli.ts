#!/usr/bin/env node
import { openAsBlob } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, basename, dirname } from "node:path";
import { EpubMergeError } from "./errors.js";
import { inspectEpubFile } from "./inspect.js";
import { mergeEpubTo } from "./merge.js";
import { splitEpubTo } from "./split.js";
import type { ZipSink } from "./zip.js";

async function writeOutput(path: string, write: (sink: ZipSink) => Promise<unknown>) {
  const temporaryDir = await mkdtemp(join(dirname(path), ".epub-toolkit-"));
  const temporaryFile = join(temporaryDir, "output.epub");
  try {
    const file = await open(temporaryFile, "wx");
    try {
      await write(async (chunks) => {
        for (const chunk of chunks) await file.writeFile(chunk);
      });
    } finally {
      await file.close();
    }
    await rename(temporaryFile, path);
  } finally {
    await rm(temporaryDir, { recursive: true, force: true });
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (
    ["--help", "-h"].includes(command) ||
    args.includes("--help") ||
    args.includes("-h")
  ) {
    usage();
    return 0;
  }
  try {
    if (command === "merge") return await runMerge(args);
    if (command === "inspect") return await runInspect(args);
    if (command === "split") return await runSplit(args);
    usage();
    return 2;
  } catch (error) {
    if (error instanceof EpubMergeError || error instanceof Error) {
      console.error(`Error: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

async function runMerge(args: string[]): Promise<number> {
  let title: string | undefined;
  let structure: "volume" | "flat" = "volume";
  let inputOrder = false;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--title") {
      title = args[++i];
      if (!title) throw new EpubMergeError("--title requires a value");
    } else if (arg === "--structure") {
      structure = args[++i] as "volume" | "flat";
      if (!structure) throw new EpubMergeError("--structure requires a value");
    } else if (arg === "--input-order") inputOrder = true;
    else if (arg.startsWith("--"))
      throw new EpubMergeError(`Unknown option: ${arg}`);
    else rest.push(arg);
  }
  if (rest.length < 2)
    throw new EpubMergeError("merge requires OUTPUT and INPUT...");
  const [output, ...inputs] = rest;
  const files = await Promise.all(
    inputs.map(async (name) => ({ name, file: await openAsBlob(name) })),
  );
  await writeOutput(output, (sink) => mergeEpubTo(
    basename(output), files, { title, structure, inputOrder }, sink,
    { digest: (data) => createHash("sha256").update(data).digest("hex") },
  ));
  return 0;
}

async function runInspect(args: string[]): Promise<number> {
  if (args.length !== 1) throw new EpubMergeError("inspect requires INPUT");
  console.log(JSON.stringify(await inspectEpubFile(await openAsBlob(args[0])), null, 2));
  return 0;
}

async function runSplit(args: string[]): Promise<number> {
  let outDir = "";
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--out-dir") outDir = args[++i];
    else if (arg.startsWith("--"))
      throw new EpubMergeError(`Unknown option: ${arg}`);
    else rest.push(arg);
  }
  if (rest.length !== 1 || !outDir)
    throw new EpubMergeError("split requires INPUT --out-dir DIR");
  await mkdir(outDir, { recursive: true });
  const completed: string[] = [];
  try {
    await splitEpubTo(await openAsBlob(rest[0]), async (name, write) => {
      await writeOutput(join(outDir, name), write);
      completed.push(name);
    });
  } catch (error) {
    if (!completed.length) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new EpubMergeError(`${message}. Restored before failure: ${completed.join(", ")}`);
  }
  return 0;
}

function usage(): void {
  console.log(`EPUB Toolkit 1.2.0
usage: epub-toolkit COMMAND
  merge OUTPUT INPUT... [--title TITLE] [--structure volume|flat] [--input-order]
  split INPUT --out-dir DIR
  inspect INPUT

Split reconstructs source volumes from EPUBs merged with this tool.`);
}

process.exitCode = await main(process.argv.slice(2));
