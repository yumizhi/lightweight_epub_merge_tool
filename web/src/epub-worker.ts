import { mergeEpubFiles, type PreparedBook } from "../../ts/src/merge.js";
import { splitEpubFile } from "../../ts/src/split.js";
import { readSummaryAsync } from "../../ts/src/epub-io.js";
import { inspectSummary } from "../../ts/src/inspect.js";
import { MERGE_MANIFEST_PATH } from "../../ts/src/merge-record.js";
import { orderKey } from "../../ts/src/ordering.js";
import { archiveFiles } from "../../ts/src/zip.js";
import { openZipBlob } from "../../ts/src/zip-reader.js";
import type { WorkerReply, WorkerRequest, WorkerResponse } from "./worker-protocol";

const books = new Map<string, PreparedBook>();

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  if (request.type === "retain") {
    const ids = new Set(request.ids);
    for (const id of books.keys()) {
      if (!ids.has(id)) books.delete(id);
    }
    return;
  }
  let response: WorkerResponse;
  const onProgress = (
    progress: import("../../ts/src/models.js").ProcessingProgress,
  ) => {
    if (
      progress.phase === "resources" &&
      progress.completed % 16 &&
      progress.completed !== progress.total
    )
      return;
    self.postMessage({
      type: "progress",
      progress,
      requestId: request.requestId,
    } satisfies WorkerReply);
  };
  try {
    if (request.type === "analyze") {
      const file = request.file;
      const archive = await openZipBlob(file.file);
      const summary = await readSummaryAsync(file.name, archive);
      const report = inspectSummary(summary, await archive.get(MERGE_MANIFEST_PATH), archive.index);
      if (file.id) books.set(file.id, { index: archive.index, summary });
      let key: number[] | undefined;
      try {
        key = orderKey({
          basename: file.name,
          title: report.title,
          toc: report.toc,
        });
      } catch {
        /* Manual ordering remains available. */
      }
      response = {
        type: "analyze",
        report,
        orderKey: key,
      };
    } else if (request.type === "merge") {
      const prepared = new Map<Blob, PreparedBook>();
      for (const file of request.files) {
        const book = file.id ? books.get(file.id) : undefined;
        if (book) prepared.set(file.file, book);
      }
      response = {
        type: "merge",
        ...(await mergeEpubFiles(
          request.outputName,
          request.files,
          request.options,
          { onProgress, prepared },
        )),
      };
    } else if (request.type === "split") {
      response = {
        type: "split",
        results: await splitEpubFile(request.file.file, { onProgress }),
      };
    } else {
      response = {
        type: "archive",
        name: "epub-volumes.zip",
        blob: await archiveFiles(request.files, onProgress),
      };
    }
  } catch (error) {
    response = {
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  // Blob structured cloning shares immutable backing storage. No ArrayBuffer
  // result copy or full output concatenation is needed on the main thread.
  self.postMessage({
    ...response,
    requestId: request.requestId,
  } satisfies WorkerReply);
};
