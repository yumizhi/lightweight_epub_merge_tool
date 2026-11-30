import type { MergeOptions, ProcessingProgress } from "../../ts/src/models.js";
import type { InspectReport } from "../../ts/src/inspect.js";
export type WorkerFile = { name: string; file: Blob; id?: string };
export type WorkerTask =
  | { type: "analyze"; file: WorkerFile }
  | {
      type: "merge";
      outputName: string;
      files: WorkerFile[];
      options: MergeOptions;
    }
  | { type: "split"; file: WorkerFile }
  | { type: "archive"; files: WorkerFile[] };
export type WorkerRequest =
  | (WorkerTask & { requestId: number })
  | { type: "retain"; ids: string[] };
export type WorkerResponse =
  | { type: "analyze"; report: InspectReport; orderKey?: number[] }
  | { type: "merge" | "archive"; name: string; blob: Blob }
  | { type: "split"; results: { name: string; blob: Blob }[] }
  | { type: "error"; message: string };
export type WorkerReply = (
  | WorkerResponse
  | { type: "progress"; progress: ProcessingProgress }
) & { requestId: number };
