import fs from "node:fs";
import path from "node:path";
import { appRoot } from "./app-root.js";

export interface FaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
}

export interface FaceCrop {
  jpeg: Buffer;
  box: FaceBox;
  score: number;
}

type BlazeModel = {
  estimateFaces: (
    input: unknown,
    returnTensors?: boolean,
  ) => Promise<Array<{
    topLeft: number[] | { dataSync?: () => Float32Array };
    bottomRight: number[] | { dataSync?: () => Float32Array };
    probability?: number[] | { dataSync?: () => Float32Array };
  }>>;
};

let modelPromise: Promise<BlazeModel> | null = null;

const DETECT_MAX = 480;
const MIN_SCORE = 0.7;
const PAD = 0.35;

function logLine(message: string) {
  try {
    const dir = path.join(appRoot(), ".idea", "log");
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date();
    const day = `${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, "0")}${String(stamp.getDate()).padStart(2, "0")}`;
    const files = fs.readdirSync(dir).filter((name) => name.startsWith(day) && name.endsWith(".log")).sort();
    const target = files.length
      ? path.join(dir, files[files.length - 1])
      : path.join(dir, `${day}${String(stamp.getHours()).padStart(2, "0")}${String(stamp.getMinutes()).padStart(2, "0")}-face-detect.log`);
    fs.appendFileSync(target, `${stamp.toISOString()} ${message}\n`);
  } catch {
    /* logging must never break scan */
  }
}

async function loadModel(): Promise<BlazeModel> {
  const tf = await import("@tensorflow/tfjs");
  await import("@tensorflow/tfjs-backend-cpu");
  await tf.setBackend("cpu");
  await tf.ready();
  const blaze = await import("@tensorflow-models/blazeface");
  const model = await blaze.load();
  logLine("face-detect model ready (blazeface cpu)");
  return model as BlazeModel;
}

function ensureModel(): Promise<BlazeModel> {
  if (!modelPromise) {
    modelPromise = loadModel().catch((error) => {
      modelPromise = null;
      throw error;
    });
  }
  return modelPromise;
}

export function warmFaceDetect(): void {
  void ensureModel().catch((error) => {
    logLine(`face-detect warm failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function asPair(value: unknown): [number, number] | null {
  if (!value) return null;
  if (Array.isArray(value) && value.length >= 2) return [Number(value[0]), Number(value[1])];
  if (typeof value === "object" && value && "dataSync" in value && typeof (value as { dataSync?: unknown }).dataSync === "function") {
    const data = (value as { dataSync: () => Float32Array }).dataSync();
    if (data.length >= 2) return [Number(data[0]), Number(data[1])];
  }
  return null;
}

function asScore(value: unknown): number {
  if (!value) return 0;
  if (Array.isArray(value) && value.length) return Number(value[0]) || 0;
  if (typeof value === "object" && value && "dataSync" in value && typeof (value as { dataSync?: unknown }).dataSync === "function") {
    const data = (value as { dataSync: () => Float32Array }).dataSync();
    return data.length ? Number(data[0]) || 0 : 0;
  }
  return 0;
}

function jpegToRgbTensor(
  tf: typeof import("@tensorflow/tfjs"),
  jpeg: typeof import("jpeg-js"),
  buffer: Buffer,
) {
  const raw = jpeg.decode(buffer, { useTArray: true, maxMemoryUsageInMB: 96 });
  if (!raw?.width || !raw?.height || !raw.data?.length) {
    throw new Error("Could not decode JPEG for face detect");
  }
  const scale = Math.min(1, DETECT_MAX / Math.max(raw.width, raw.height));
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
  return {
    tensor: tf.tensor3d(rgb, [height, width, 3]),
    scale,
    fullWidth: raw.width,
    fullHeight: raw.height,
    rgba: raw.data as Uint8Array,
  };
}

function cropJpeg(
  jpeg: typeof import("jpeg-js"),
  rgba: Uint8Array,
  fullWidth: number,
  fullHeight: number,
  box: FaceBox,
): Buffer {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(fullWidth, Math.ceil(box.x + box.width));
  const y1 = Math.min(fullHeight, Math.ceil(box.y + box.height));
  const width = Math.max(1, x1 - x0);
  const height = Math.max(1, y1 - y0);
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const srcRow = ((y0 + y) * fullWidth + x0) * 4;
    const dstRow = y * width * 4;
    out.set(rgba.subarray(srcRow, srcRow + width * 4), dstRow);
  }
  const encoded = jpeg.encode({ data: out, width, height }, 85);
  return Buffer.from(encoded.data);
}

function padBox(x0: number, y0: number, x1: number, y1: number, fullW: number, fullH: number): FaceBox {
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const padX = w * PAD;
  const padY = h * PAD;
  const left = Math.max(0, x0 - padX);
  const top = Math.max(0, y0 - padY);
  const right = Math.min(fullW, x1 + padX);
  const bottom = Math.min(fullH, y1 + padY);
  return {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
    score: 0,
  };
}

/** Detect faces in a JPEG and return padded face crops (largest first). */
export async function detectFacesInJpeg(buffer: Buffer, minScore = MIN_SCORE): Promise<FaceCrop[]> {
  const [model, tf, jpeg] = await Promise.all([
    ensureModel(),
    import("@tensorflow/tfjs"),
    import("jpeg-js"),
  ]);
  const prepared = jpegToRgbTensor(tf, jpeg, buffer);
  try {
    const preds = await model.estimateFaces(prepared.tensor, false);
    const crops: FaceCrop[] = [];
    for (const pred of preds) {
      const topLeft = asPair(pred.topLeft);
      const bottomRight = asPair(pred.bottomRight);
      const score = asScore(pred.probability);
      if (!topLeft || !bottomRight || score < minScore) continue;
      const x0 = topLeft[0] / prepared.scale;
      const y0 = topLeft[1] / prepared.scale;
      const x1 = bottomRight[0] / prepared.scale;
      const y1 = bottomRight[1] / prepared.scale;
      const box = padBox(x0, y0, x1, y1, prepared.fullWidth, prepared.fullHeight);
      box.score = Math.round(score * 1000) / 1000;
      const jpegBuf = cropJpeg(jpeg, prepared.rgba, prepared.fullWidth, prepared.fullHeight, box);
      if (jpegBuf.length < 64) continue;
      crops.push({ jpeg: jpegBuf, box, score: box.score });
    }
    crops.sort((a, b) => b.score - a.score || (b.box.width * b.box.height) - (a.box.width * a.box.height));
    return crops;
  } finally {
    prepared.tensor.dispose();
  }
}
