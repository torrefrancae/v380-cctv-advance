import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LiveRecorder } from "../src/live-record.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v380-motion-"));
const recorder = new LiveRecorder(dir, "motion");
recorder.holdMs = 250;
recorder.minPercent = 2;
recorder.holdPercent = 0.5;

try {
  recorder.sampleMotion(8);
  if (!recorder.status().motion) throw new Error("a real change did not show motion");
  const armed = recorder.armedUntil;
  recorder.sampleMotion(0.8);
  if (recorder.armedUntil <= armed) throw new Error("the open burst did not keep a small change");
  await new Promise((resolve) => setTimeout(resolve, 400));
  const settled = recorder.armedUntil;
  recorder.sampleMotion(0.8);
  if (recorder.armedUntil !== settled) throw new Error("a still picture kept the motion burst open");
  if (recorder.status().motion) throw new Error("motion stayed on after the picture went still");

  recorder.armedUntil = Date.now() + 10_000;
  recorder.started = Date.now() - 400_000;
  const nal = Buffer.from([0, 0, 0, 1, 0x40]);
  recorder.write(nal);
  if (!recorder.segmentDue) throw new Error("a long clip did not schedule a rotation");
  for (let i = 0; i < 30; i += 1) recorder.write(nal);
  if (!recorder.segmentDue) throw new Error("rotation was scheduled more than once");
  console.log("e2e-motion-hold OK");
} finally {
  await recorder.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
