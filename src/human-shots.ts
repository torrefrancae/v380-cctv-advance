import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { sameLibraryCamera, type LibraryCamera } from "./library-camera.js";
import { resolveOutDir } from "./media.js";

/** Grouped frame: day/humans/HHMMSS/000.jpg */
const FRAME = /^\d{4}-\d{2}-\d{2}\/humans\/\d{6}(-\d+)?\/\d{3}\.jpg$/;
/** Legacy flat still from earlier builds. */
const LEGACY = /^\d{4}-\d{2}-\d{2}\/humans\/\d{6}(-\d+)?\.jpg$/;

export interface HumanShot {
  /** Cover / current file path relative to outDir. */
  file: string;
  /** Group folder relative path, or same as file for legacy singles. */
  group: string;
  frames: string[];
  bytes: number;
  score: number;
  mtimeMs: number;
  count: number;
}

function stampParts(at = new Date()) {
  const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
  const time = `${String(at.getHours()).padStart(2, "0")}${String(at.getMinutes()).padStart(2, "0")}${String(at.getSeconds()).padStart(2, "0")}`;
  return { day, time };
}

function metaPath(full: string): string {
  return `${full}.json`;
}

function readShotMeta(full: string): { score: number; cameraId?: number } {
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath(full), "utf8")) as { score?: number; cameraId?: number };
    const score = Number(raw.score);
    const cameraId = Number(raw.cameraId);
    return {
      score: Number.isFinite(score) && score > 0 ? Math.round(Math.min(1, score) * 1000) / 1000 : 0,
      cameraId: Number.isInteger(cameraId) && cameraId > 0 ? cameraId : undefined,
    };
  } catch {
    return { score: 0 };
  }
}

function readScore(full: string): number {
  return readShotMeta(full).score;
}

function writeScore(full: string, score: number, cameraId = 0) {
  const amount = Math.max(0, Math.min(1, Number(score) || 0));
  if (amount <= 0 && cameraId <= 0) return;
  const body: { score: number; cameraId?: number } = { score: Math.round(amount * 1000) / 1000 };
  if (cameraId > 0) body.cameraId = cameraId;
  fs.writeFileSync(metaPath(full), JSON.stringify(body) + "\n");
}

function nextGroupFolder(humansRoot: string, time: string): string {
  const first = path.join(humansRoot, time);
  if (!fs.existsSync(first)) return first;
  for (let n = 2; n < 1000; n += 1) {
    const folder = path.join(humansRoot, `${time}-${n}`);
    if (!fs.existsSync(folder)) return folder;
  }
  return path.join(humansRoot, `${time}-${Date.now()}`);
}

function listFrameFiles(groupDir: string): string[] {
  if (!fs.existsSync(groupDir) || !fs.statSync(groupDir).isDirectory()) return [];
  return fs.readdirSync(groupDir)
    .filter((name) => /^\d{3}\.jpg$/i.test(name))
    .sort()
    .map((name) => path.join(groupDir, name));
}

function nextFrameName(groupDir: string): string {
  const existing = listFrameFiles(groupDir);
  const next = existing.length;
  return `${String(next).padStart(3, "0")}.jpg`;
}

export function isHumanShotPath(file: string): boolean {
  const normalized = file.replaceAll("\\", "/");
  return FRAME.test(normalized) || LEGACY.test(normalized);
}

export function resolveHumanShot(outDir: string | undefined, file: string): string | null {
  const normalized = file.replaceAll("\\", "/");
  if (!FRAME.test(normalized) && !LEGACY.test(normalized)) return null;
  const dir = resolveOutDir(outDir);
  const full = path.resolve(dir, normalized);
  const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!full.startsWith(root)) return null;
  return full;
}

export function humanGroupKey(file: string): string {
  const normalized = file.replaceAll("\\", "/");
  const frame = FRAME.exec(normalized);
  if (frame) return normalized.replace(/\/\d{3}\.jpg$/i, "");
  return normalized;
}

/** Frames in the same burst as this file (cover first). */
export function listHumanFrames(outDir: string | undefined, file: string): string[] {
  const normalized = file.replaceAll("\\", "/");
  const dir = resolveOutDir(outDir);
  if (LEGACY.test(normalized)) {
    const full = resolveHumanShot(outDir, normalized);
    return full && fs.existsSync(full) ? [normalized] : [];
  }
  const group = humanGroupKey(normalized);
  const groupDir = path.resolve(dir, group);
  const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!groupDir.startsWith(root) || !fs.existsSync(groupDir)) return [];
  return listFrameFiles(groupDir).map((full) => path.relative(dir, full).split(path.sep).join("/"));
}

export interface SaveHumanShotResult {
  file: string;
  group: string;
  index: number;
}

/**
 * Save a detection still. Pass `group` to append under an existing burst;
 * omit/null to start a new main thumbnail group.
 */
export function saveHumanShot(
  outDir: string | undefined,
  jpeg: Buffer,
  score = 0,
  at: Date = new Date(),
  group: string | null = null,
  cameraId = 0,
): SaveHumanShotResult | null {
  if (!jpeg?.length || !outDir) return null;
  const dir = resolveOutDir(outDir);
  const { day, time } = stampParts(at);
  const humansRoot = path.join(dir, day, "humans");
  fs.mkdirSync(humansRoot, { recursive: true });

  let groupRel = group?.replaceAll("\\", "/") || "";
  let groupDir: string;
  if (groupRel && /^\d{4}-\d{2}-\d{2}\/humans\/\d{6}(-\d+)?$/.test(groupRel)) {
    groupDir = path.resolve(dir, groupRel);
    const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
    if (!groupDir.startsWith(root)) return null;
    fs.mkdirSync(groupDir, { recursive: true });
  } else {
    groupDir = nextGroupFolder(humansRoot, time);
    fs.mkdirSync(groupDir, { recursive: true });
    groupRel = path.relative(dir, groupDir).split(path.sep).join("/");
  }

  const name = nextFrameName(groupDir);
  const full = path.join(groupDir, name);
  fs.writeFileSync(full, jpeg);
  writeScore(full, score, cameraId);
  const index = Number(name.slice(0, 3));
  const file = `${groupRel}/${name}`;
  return { file, group: groupRel, index };
}

export function listHumanShots(outDir: string | undefined, day?: string, camera?: LibraryCamera): HumanShot[] {
  const dir = resolveOutDir(outDir);
  if (!fs.existsSync(dir)) return [];
  const shots: HumanShot[] = [];
  const dates = day ? [day] : fs.readdirSync(dir);
  for (const date of dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const folder = path.join(dir, date, "humans");
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) continue;
    for (const name of fs.readdirSync(folder)) {
      const full = path.join(folder, name);
      if (/^\d{6}(-\d+)?\.jpg$/i.test(name) && fs.statSync(full).isFile()) {
        const stat = fs.statSync(full);
        if (stat.size < 64) continue;
        const file = `${date}/humans/${name}`;
        if (!sameLibraryCamera(readShotMeta(full).cameraId, camera)) continue;
        shots.push({
          file,
          group: file,
          frames: [file],
          bytes: stat.size,
          score: readScore(full),
          mtimeMs: stat.mtimeMs,
          count: 1,
        });
        continue;
      }
      if (!/^\d{6}(-\d+)?$/.test(name) || !fs.statSync(full).isDirectory()) continue;
      const framesFull = listFrameFiles(full);
      if (!framesFull.length) continue;
      const coverFull = framesFull[0];
      if (!sameLibraryCamera(readShotMeta(coverFull).cameraId, camera)) continue;
      const coverStat = fs.statSync(coverFull);
      if (coverStat.size < 64) continue;
      const group = `${date}/humans/${name}`;
      const frames = framesFull.map((item) => path.relative(dir, item).split(path.sep).join("/"));
      shots.push({
        file: frames[0],
        group,
        frames,
        bytes: coverStat.size,
        score: readScore(coverFull),
        mtimeMs: coverStat.mtimeMs,
        count: frames.length,
      });
    }
  }
  shots.sort((a, b) => a.file.localeCompare(b.file));
  return shots;
}

export function removeHumanShot(outDir: string | undefined, file: string): boolean {
  const normalized = file.replaceAll("\\", "/");
  const dir = resolveOutDir(outDir);
  if (LEGACY.test(normalized)) {
    const full = resolveHumanShot(outDir, normalized);
    if (!full || !fs.existsSync(full)) return false;
    fs.rmSync(full, { force: true });
    fs.rmSync(metaPath(full), { force: true });
    return true;
  }
  if (!FRAME.test(normalized)) return false;
  const group = humanGroupKey(normalized);
  const groupDir = path.resolve(dir, group);
  const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!groupDir.startsWith(root) || !fs.existsSync(groupDir)) return false;
  fs.rmSync(groupDir, { recursive: true, force: true });
  return true;
}

export function pipeHumanShot(req: http.IncomingMessage, res: http.ServerResponse, file: string, download = false) {
  const stat = fs.statSync(file);
  const name = path.basename(file).replace(/[^\w.\-]+/g, "_") || "human.jpg";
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
