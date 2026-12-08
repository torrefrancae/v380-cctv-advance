import { parentPort } from "node:worker_threads";
import { scoreHumanJpeg, warmHumanModel } from "./human-detect.js";

interface Job {
  id?: number;
  jpeg?: Uint8Array;
  minScore?: number;
  warm?: boolean;
}

parentPort?.on("message", (job: Job) => {
  if (job.warm) {
    void warmHumanModel().catch(() => undefined);
    return;
  }
  const id = Number(job.id) || 0;
  void scoreHumanJpeg(Buffer.from(job.jpeg || []), Number(job.minScore) || 0.5)
    .then((result) => parentPort?.postMessage({ id, ...result }))
    .catch((error: unknown) => parentPort?.postMessage({
      id,
      found: false,
      score: 0,
      ready: false,
      error: error instanceof Error ? error.message : String(error),
    }));
});
