import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { appRoot } from "./app-root.js";
import { personBadgeMs, readLiveSettings } from "./live-settings.js";

export interface HumanDetectResult {
  found: boolean;
  score: number;
  ready: boolean;
  /** When this result was produced. A person hit older than the badge window is not current. */
  at?: number;
  error?: string;
}

type CocoModel = {
  detect: (
    img: unknown,
    maxNumBoxes?: number,
    minScore?: number,
  ) => Promise<Array<{ class: string; score: number }>>;
};

let modelPromise: Promise<CocoModel> | null = null;
let lastRunAt = 0;
let lastResult: HumanDetectResult = { found: false, score: 0, ready: false };
let inflight: Promise<HumanDetectResult> | null = null;
let humanWorker: Worker | null = null;
let humanJob = 0;
const humanWait = new Map<number, {
  resolve: (result: HumanDetectResult) => void;
  reject: (error: Error) => void;
}>();

const MAX_WIDTH = 320;
const MIN_GAP_MS = 1500;

function logLine(message: string) {
  try {
    const dir = path.join(appRoot(), ".idea", "log");
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date();
    const day = `${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, "0")}${String(stamp.getDate()).padStart(2, "0")}`;
    const files = fs.readdirSync(dir).filter((name) => name.startsWith(day) && name.endsWith(".log")).sort();
    const target = files.length
      ? path.join(dir, files[files.length - 1])
      : path.join(dir, `${day}${String(stamp.getHours()).padStart(2, "0")}${String(stamp.getMinutes()).padStart(2, "0")}-human-detect.log`);
    fs.appendFileSync(target, `${stamp.toISOString()} ${message}\n`);
  } catch {
    /* logging must never break live */
  }
}

async function loadModel(): Promise<CocoModel> {
  const tf = await import("@tensorflow/tfjs");
  await import("@tensorflow/tfjs-backend-cpu");
  await tf.setBackend("cpu");
  await tf.ready();
  const cocoSsd = await import("@tensorflow-models/coco-ssd");
  const model = await cocoSsd.load({ base: "lite_mobilenet_v2" });
  logLine("human-detect model ready (lite_mobilenet_v2 cpu)");
  return model as CocoModel;
}

export function warmHumanModel(): Promise<void> {
  return ensureModel().then(() => undefined);
}

function ensureModel(): Promise<CocoModel> {
  if (!modelPromise) {
    modelPromise = loadModel().catch((error) => {
      modelPromise = null;
      throw error;
    });
  }
  return modelPromise;
}

function startHumanWorker(): Worker {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "human-worker.mjs");
  const child = new Worker(file);
  child.on("message", (message: HumanDetectResult & { id: number }) => {
    const wait = humanWait.get(message.id);
    if (!wait) return;
    humanWait.delete(message.id);
    if (message.error) {
      wait.reject(new Error(message.error));
      return;
    }
    wait.resolve({ found: Boolean(message.found), score: Number(message.score) || 0, ready: message.ready !== false });
  });
  const fail = (error: Error) => {
    if (humanWorker === child) humanWorker = null;
    for (const wait of humanWait.values()) wait.reject(error);
    humanWait.clear();
  };
  child.on("error", fail);
  child.on("exit", (code) => {
    if (code) fail(new Error(`human worker exited ${code}`));
    else if (humanWorker === child) humanWorker = null;
  });
  child.unref();
  return child;
}

function humanWorkerHandle(): Worker {
  if (!humanWorker) humanWorker = startHumanWorker();
  return humanWorker;
}

/** Person check off the live thread. The model run is synchronous CPU work and was freezing the picture. */
function scoreOnWorker(jpeg: Buffer, minScore: number): Promise<HumanDetectResult> {
  const id = humanJob + 1;
  humanJob = id;
  const child = humanWorkerHandle();
  const copy = new Uint8Array(jpeg);
  return new Promise((resolve, reject) => {
    humanWait.set(id, { resolve, reject });
    child.postMessage({ id, jpeg: copy, minScore }, [copy.buffer]);
  });
}

/** Warm the model after Live opens so the first motion hit is faster. */
export function warmHumanDetect(): void {
  if (!readLiveSettings().humanDetectEnabled) return;
  humanWorkerHandle().postMessage({ warm: true });
}

function currentResult(result: HumanDetectResult): HumanDetectResult {
  if (!result.found) return result;
  if (!result.at || Date.now() - result.at > personBadgeMs()) {
    return { ...result, found: false, score: 0 };
  }
  return result;
}

export function lastHumanDetect(): HumanDetectResult {
  return currentResult(lastResult);
}

function jpegToRgbTensor(
  tf: typeof import("@tensorflow/tfjs"),
  jpeg: typeof import("jpeg-js"),
  buffer: Buffer,
) {
  const raw = jpeg.decode(buffer, { useTArray: true, maxMemoryUsageInMB: 64 });
  if (!raw?.width || !raw?.height || !raw.data?.length) {
    throw new Error("Could not decode live JPEG for human detect");
  }
  const scale = Math.min(1, MAX_WIDTH / raw.width);
  const width = Math.max(1, Math.round(raw.width * scale));
  const height = Math.max(1, Math.round(raw.height * scale));
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(raw.height - 1, Math.floor(y / scale));
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(raw.width - 1, Math.floor(x / scale));
      const si = (sy * raw.width + sx) * 4;
      const di = (y * width + x) * 3;
      rgb[di] = raw.data[si];
      rgb[di + 1] = raw.data[si + 1];
      rgb[di + 2] = raw.data[si + 2];
    }
  }
  return tf.tensor3d(rgb, [height, width, 3]);
}

export async function scoreHumanJpeg(jpegBuffer: Buffer, minScore: number): Promise<HumanDetectResult> {
  const [model, tf, jpeg] = await Promise.all([
    ensureModel(),
    import("@tensorflow/tfjs"),
    import("jpeg-js"),
  ]);
  const tensor = jpegToRgbTensor(tf, jpeg, jpegBuffer);
  try {
    const preds = await model.detect(tensor, 8, Math.max(0.1, minScore * 0.75));
    let best = 0;
    for (const pred of preds) {
      if (pred.class !== "person") continue;
      best = Math.max(best, Number(pred.score) || 0);
    }
    const found = best >= minScore;
    return { found, score: Math.round(best * 1000) / 1000, ready: true };
  } finally {
    tensor.dispose();
  }
}

/** Live path: rate-limited so motion sampling does not stack model runs. */
export async function detectHumanInJpeg(jpegBuffer: Buffer | null | undefined): Promise<HumanDetectResult> {
  const settings = readLiveSettings();
  if (!settings.humanDetectEnabled) {
    lastResult = { found: false, score: 0, ready: false };
    return lastResult;
  }
  if (!jpegBuffer?.length) {
    lastResult = { ...lastResult, found: false, score: 0, ready: Boolean(modelPromise) };
    return lastResult;
  }
  const now = Date.now();
  if (inflight) return inflight;
  if (now - lastRunAt < MIN_GAP_MS && lastResult.ready) return lastResult;

  lastRunAt = now;
  inflight = (async () => {
    try {
      lastResult = { ...await scoreOnWorker(jpegBuffer, settings.humanDetectMinScore), at: Date.now() };
      if (lastResult.found) logLine(`human-detect hit score=${lastResult.score}`);
      return lastResult;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastResult = { found: false, score: 0, ready: false, error: message };
      logLine(`human-detect error: ${message}`);
      return lastResult;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Batch / backfill path: every frame is scored (no live throttle). */
export async function detectHumanInJpegStrict(
  jpegBuffer: Buffer | null | undefined,
  minScore?: number,
): Promise<HumanDetectResult> {
  const settings = readLiveSettings();
  const floor = Number.isFinite(minScore) ? Number(minScore) : settings.humanDetectMinScore;
  if (!jpegBuffer?.length) return { found: false, score: 0, ready: Boolean(modelPromise) };
  try {
    const result = await scoreHumanJpeg(jpegBuffer, floor);
    if (result.found) logLine(`human-detect backfill hit score=${result.score}`);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logLine(`human-detect backfill error: ${message}`);
    return { found: false, score: 0, ready: false, error: message };
  }
}
