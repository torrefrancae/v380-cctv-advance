import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { readSidecarCamera, sameLibraryCamera, type LibraryCamera } from "./library-camera.js";
import { resolveOutDir } from "./media.js";

/** day/faces/<sourceKey>/<nnn>.jpg — sourceKey from humans path without day. */
const FACE = /^\d{4}-\d{2}-\d{2}\/faces\/[^/]+\/\d{3}\.jpg$/;

export interface FaceShot {
  file: string;
  source: string;
  /** Burst collection id, e.g. 2026-12-04/faces/002252 (all 10s sub-stills). */
  group: string;
  bytes: number;
  score: number;
  mtimeMs: number;
}

export interface FaceCollection {
  /** day/faces/<burstKey> */
  group: string;
  /** Cover face path (best score). */
  file: string;
  frames: string[];
  count: number;
  score: number;
  mtimeMs: number;
}

function metaPath(full: string): string {
  return `${full}.json`;
}

function readMeta(full: string): { source?: string; score?: number; cameraId?: number } {
  try {
    return JSON.parse(fs.readFileSync(metaPath(full), "utf8")) as { source?: string; score?: number; cameraId?: number };
  } catch {
    return {};
  }
}

function writeMeta(full: string, source: string, score: number, cameraId = 0) {
  const body: { source: string; score: number; cameraId?: number } = {
    source,
    score: Math.round(Math.max(0, Math.min(1, score)) * 1000) / 1000,
  };
  if (cameraId > 0) body.cameraId = cameraId;
  fs.writeFileSync(metaPath(full), JSON.stringify(body) + "\n");
}

function faceCamera(full: string, source: string, outDir: string): number | undefined {
  const tagged = Number(readMeta(full).cameraId);
  if (Number.isInteger(tagged) && tagged > 0) return tagged;
  if (!source) return undefined;
  const human = path.resolve(outDir, source);
  const root = outDir.endsWith(path.sep) ? outDir : outDir + path.sep;
  if (!human.startsWith(root)) return undefined;
  return readSidecarCamera(human);
}

/** Turn 2026-12-04/humans/002252/000.jpg → 002252-000 */
export function faceSourceKey(humanRel: string): string {
  const normalized = humanRel.replaceAll("\\", "/");
  const match = /^\d{4}-\d{2}-\d{2}\/humans\/(.+)\.jpg$/i.exec(normalized);
  if (!match) return normalized.replace(/[^\w.-]+/g, "_").slice(0, 80);
  return match[1].replaceAll("/", "-");
}

/** Burst folder key without the 10s frame suffix: 002252-000 → 002252 */
export function faceBurstKey(sourceKey: string): string {
  return sourceKey.replace(/-\d{3}$/, "");
}

export function faceCollectionId(day: string, burstKey: string): string {
  return `${day}/faces/${burstKey}`;
}

export function collectionIdForFace(file: string): string {
  const normalized = file.replaceAll("\\", "/");
  const match = /^(\d{4}-\d{2}-\d{2})\/faces\/([^/]+)\//.exec(normalized);
  if (!match) return normalized;
  return faceCollectionId(match[1], faceBurstKey(match[2]));
}

function listFaceFiles(groupDir: string): string[] {
  if (!fs.existsSync(groupDir) || !fs.statSync(groupDir).isDirectory()) return [];
  return fs.readdirSync(groupDir)
    .filter((name) => /^\d{3}\.jpg$/i.test(name))
    .sort()
    .map((name) => path.join(groupDir, name));
}

function nextFaceName(groupDir: string): string {
  return `${String(listFaceFiles(groupDir).length).padStart(3, "0")}.jpg`;
}

export function isFaceShotPath(file: string): boolean {
  return FACE.test(file.replaceAll("\\", "/"));
}

export function resolveFaceShot(outDir: string | undefined, file: string): string | null {
  const normalized = file.replaceAll("\\", "/");
  if (!FACE.test(normalized)) return null;
  const dir = resolveOutDir(outDir);
  const full = path.resolve(dir, normalized);
  const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!full.startsWith(root)) return null;
  return full;
}

/** Replace faces for one source screenshot; returns relative paths saved. */
export function replaceFacesForSource(
  outDir: string | undefined,
  sourceRel: string,
  crops: Array<{ jpeg: Buffer; score: number }>,
  cameraId = 0,
): string[] {
  const dir = resolveOutDir(outDir);
  const normalized = sourceRel.replaceAll("\\", "/");
  const day = normalized.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  const key = faceSourceKey(normalized);
  const groupDir = path.join(dir, day, "faces", key);
  fs.rmSync(groupDir, { recursive: true, force: true });
  if (!crops.length) return [];
  fs.mkdirSync(groupDir, { recursive: true });
  const saved: string[] = [];
  for (const crop of crops) {
    const name = nextFaceName(groupDir);
    const full = path.join(groupDir, name);
    fs.writeFileSync(full, crop.jpeg);
    writeMeta(full, normalized, crop.score, cameraId);
    saved.push(`${day}/faces/${key}/${name}`);
  }
  return saved;
}

export function listFaceShots(outDir: string | undefined, day?: string, camera?: LibraryCamera): FaceShot[] {
  const dir = resolveOutDir(outDir);
  if (!fs.existsSync(dir)) return [];
  const shots: FaceShot[] = [];
  const dates = day ? [day] : fs.readdirSync(dir);
  for (const date of dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const folder = path.join(dir, date, "faces");
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) continue;
    for (const key of fs.readdirSync(folder)) {
      const groupDir = path.join(folder, key);
      if (!fs.statSync(groupDir).isDirectory()) continue;
      for (const full of listFaceFiles(groupDir)) {
        const stat = fs.statSync(full);
        if (stat.size < 64) continue;
        const file = path.relative(dir, full).split(path.sep).join("/");
        const meta = readMeta(full);
        if (!sameLibraryCamera(faceCamera(full, meta.source || "", dir), camera)) continue;
        shots.push({
          file,
          source: meta.source || "",
          group: faceCollectionId(date, faceBurstKey(key)),
          bytes: stat.size,
          score: Number(meta.score) || 0,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }
  shots.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  return shots;
}

/** One thumbnail per Screenshots burst; frames include faces from every 10s sub-still. */
export function listFaceCollections(outDir: string | undefined, day?: string, camera?: LibraryCamera): FaceCollection[] {
  const byGroup = new Map<string, FaceShot[]>();
  for (const shot of listFaceShots(outDir, day, camera)) {
    const list = byGroup.get(shot.group) || [];
    list.push(shot);
    byGroup.set(shot.group, list);
  }
  const collections: FaceCollection[] = [];
  for (const [group, items] of byGroup) {
    items.sort((a, b) => a.file.localeCompare(b.file));
    const best = items.slice().sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs)[0];
    collections.push({
      group,
      file: best.file,
      frames: items.map((item) => item.file),
      count: items.length,
      score: best.score,
      mtimeMs: Math.max(...items.map((item) => item.mtimeMs)),
    });
  }
  collections.sort((a, b) => b.mtimeMs - a.mtimeMs || a.group.localeCompare(b.group));
  return collections;
}

export function removeFaceShot(outDir: string | undefined, file: string): boolean {
  const full = resolveFaceShot(outDir, file);
  if (!full || !fs.existsSync(full)) return false;
  const groupDir = path.dirname(full);
  fs.rmSync(full, { force: true });
  fs.rmSync(metaPath(full), { force: true });
  if (fs.existsSync(groupDir) && !listFaceFiles(groupDir).length) {
    fs.rmSync(groupDir, { recursive: true, force: true });
  }
  return true;
}

export function pipeFaceShot(req: http.IncomingMessage, res: http.ServerResponse, file: string, download = false) {
  const stat = fs.statSync(file);
  const name = path.basename(file).replace(/[^\w.\-]+/g, "_") || "face.jpg";
  const headers: Record<string, string | number> = {
    "content-type": "image/jpeg",
    "content-length": stat.size,
    "cache-control": download ? "private, no-store" : "private, max-age=86400",
  };
  if (download) headers["content-disposition"] = `attachment; filename="${name}"`;
  const range = req.headers.range;
  if (range && !download) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const size = stat.size;
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Number(match[2]) : size - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < size) {
        const from = Math.max(0, start);
        const to = Math.min(size - 1, end);
        res.writeHead(206, {
          ...headers,
          "content-length": to - from + 1,
          "content-range": `bytes ${from}-${to}/${size}`,
          "accept-ranges": "bytes",
        });
        fs.createReadStream(file, { start: from, end: to }).pipe(res);
        return;
      }
    }
  }
  res.writeHead(200, { ...headers, "accept-ranges": "bytes" });
  fs.createReadStream(file).pipe(res);
}
