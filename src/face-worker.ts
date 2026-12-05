import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import { detectFacesInJpeg } from "./face-detect.js";

interface Job {
  id: number;
  file: string;
}

parentPort?.on("message", (job: Job) => {
  void (async () => {
    try {
      const crops = await detectFacesInJpeg(fs.readFileSync(job.file));
      const packed = crops.map((crop) => ({ jpeg: new Uint8Array(crop.jpeg), score: crop.score }));
      parentPort?.postMessage(
        { id: job.id, crops: packed },
        packed.map((crop) => crop.jpeg.buffer),
      );
    } catch (error) {
      parentPort?.postMessage({
        id: job.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
});
