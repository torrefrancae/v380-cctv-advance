import fs from "node:fs";
import path from "node:path";
import { appRoot } from "./app-root.js";
import {
  dedupeFaces,
  faceLandmarksOk,
  headBox,
  panelBox,
  shiftBox,
  sliceRgb,
  stackPanelCount,
  usablePerson,
  type PxBox,
} from "./face-frame.js";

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

type FacePred = {
  topLeft: number[] | { dataSync?: () => Float32Array };
  bottomRight: number[] | { dataSync?: () => Float32Array };
  probability?: number[] | { dataSync?: () => Float32Array };
  landmarks?: number[][];
};

type BlazeModel = {
  estimateFaces: (
    input: unknown,
    returnTensors?: boolean,
    flipHorizontal?: boolean,
    annotateBoxes?: boolean,
  ) => Promise<FacePred[]>;
};

type CocoModel = {
  detect: (
    img: unknown,
    maxNumBoxes?: number,
    minScore?: number,
  ) => Promise<Array<{ class: string; score: number; bbox: [number, number, number, number] }>>;
};

type Models = { blaze: BlazeModel; people: CocoModel };

let modelPromise: Promise<Models> | null = null;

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

async function loadModels(): Promise<Models> {
  const tf = await import("@tensorflow/tfjs");
  await import("@tensorflow/tfjs-backend-cpu");
  await tf.setBackend("cpu");
  await tf.ready();
  const blaze = await import("@tensorflow-models/blazeface");
  const coco = await import("@tensorflow-models/coco-ssd");
  const [model, people] = await Promise.all([
    blaze.load({ maxFaces: 5, scoreThreshold: 0.5 }),
    coco.load({ base: "lite_mobilenet_v2" }),
  ]);
  logLine("face-detect ready (per camera and person crop, cpu)");
  return { blaze: model as BlazeModel, people: people as CocoModel };
}

function ensureModels(): Promise<Models> {
  if (!modelPromise) {
    modelPromise = loadModels().catch((error) => {
      modelPromise = null;
      throw error;
    });
  }
  return modelPromise;
}

export function warmFaceDetect(): void {
  void ensureModels().catch((error) => {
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

function decodeJpeg(jpeg: typeof import("jpeg-js"), buffer: Buffer) {
  const raw = jpeg.decode(buffer, { useTArray: true, maxMemoryUsageInMB: 96 });
  if (!raw?.width || !raw?.height || !raw.data?.length) {
    throw new Error("Could not decode JPEG for face detect");
  }
  return { width: raw.width, height: raw.height, rgba: raw.data as Uint8Array };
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

async function facesInRegion(
  tf: typeof import("@tensorflow/tfjs"),
  model: BlazeModel,
  rgba: Uint8Array,
  fullWidth: number,
  fullHeight: number,
  region: PxBox,
  minScore: number,
): Promise<Array<{ box: PxBox; score: number }>> {
  const slice = sliceRgb(rgba, fullWidth, fullHeight, region);
  if (!slice) return [];
  const tensor = tf.tensor3d(slice.rgb, [slice.height, slice.width, 3]);
  try {
    const preds = await model.estimateFaces(tensor, false, false, true);
    const hits: Array<{ box: PxBox; score: number }> = [];
    for (const pred of preds) {
      const topLeft = asPair(pred.topLeft);
      const bottomRight = asPair(pred.bottomRight);
      const score = asScore(pred.probability);
      const marks = Array.isArray(pred.landmarks) ? pred.landmarks : [];
      if (!topLeft || !bottomRight || score < minScore || !faceLandmarksOk(marks)) continue;
      const box = shiftBox({
        x: topLeft[0],
        y: topLeft[1],
        width: Math.max(1, bottomRight[0] - topLeft[0]),
        height: Math.max(1, bottomRight[1] - topLeft[1]),
      }, slice.x, slice.y);
      if (box.width < 18 || box.height < 18) continue;
      hits.push({ box, score });
    }
    return hits;
  } finally {
    tensor.dispose();
  }
}

/** Detect faces in a JPEG and return padded face crops (largest score first). */
export async function detectFacesInJpeg(buffer: Buffer, minScore = MIN_SCORE): Promise<FaceCrop[]> {
  const [{ blaze, people }, tf, jpeg] = await Promise.all([
    ensureModels(),
    import("@tensorflow/tfjs"),
    import("jpeg-js"),
  ]);
  const image = decodeJpeg(jpeg, buffer);
  const whole = sliceRgb(image.rgba, image.width, image.height, {
    x: 0,
    y: 0,
    width: image.width,
    height: image.height,
  });
  if (!whole) return [];
  const scene = tf.tensor3d(whole.rgb, [image.height, image.width, 3]);
  let peopleBoxes: Array<{ class: string; score: number; bbox: [number, number, number, number] }> = [];
  try {
    peopleBoxes = await people.detect(scene, 8, 0.35);
  } finally {
    scene.dispose();
  }

  const hits: Array<{ box: PxBox; score: number }> = [];
  const panels = stackPanelCount(image.width, image.height);
  const panelScore = Math.max(minScore, 0.75);
  for (let index = 0; index < panels; index += 1) {
    const found = await facesInRegion(
      tf,
      blaze,
      image.rgba,
      image.width,
      image.height,
      panelBox(image.width, image.height, panels, index),
      panelScore,
    );
    hits.push(...found);
  }
  for (const person of peopleBoxes) {
    if (person.class !== "person") continue;
    const [x, y, width, height] = person.bbox;
    const body = { x, y, width, height };
    if (!usablePerson(body, person.score, image.width)) continue;
    const found = await facesInRegion(
      tf,
      blaze,
      image.rgba,
      image.width,
      image.height,
      headBox(body, image.width, image.height),
      minScore,
    );
    hits.push(...found);
  }

  const crops: FaceCrop[] = [];
  for (const hit of dedupeFaces(hits)) {
    const box = padBox(hit.box.x, hit.box.y, hit.box.x + hit.box.width, hit.box.y + hit.box.height, image.width, image.height);
    box.score = Math.round(hit.score * 1000) / 1000;
    const jpegBuf = cropJpeg(jpeg, image.rgba, image.width, image.height, box);
    if (jpegBuf.length < 64) continue;
    crops.push({ jpeg: jpegBuf, box, score: box.score });
  }
  crops.sort((a, b) => b.score - a.score || (b.box.width * b.box.height) - (a.box.width * a.box.height));
  return crops;
}
