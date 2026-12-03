import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { resolveOutDir } from "./media.js";

const SHOT = /^\d{4}-\d{2}-\d{2}\/humans\/\d{6}(-\d+)?\.jpg$/;

export interface HumanShot {
  file: string;
  bytes: number;
  score: number;
  mtimeMs: number;
}

function stampParts(at = new Date()) {
  const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
  const time = `${String(at.getHours()).padStart(2, "0")}${String(at.getMinutes()).padStart(2, "0")}${String(at.getSeconds()).padStart(2, "0")}`;
  return { day, time };
}

function nextShotName(folder: string, time: string): string {
  const first = `${time}.jpg`;
  if (!fs.existsSync(path.join(folder, first))) return first;
  for (let n = 2; n < 1000; n += 1) {
    const name = `${time}-${n}.jpg`;
    if (!fs.existsSync(path.join(folder, name))) return name;
  }
  return `${time}-${Date.now()}.jpg`;
}

function metaPath(full: string): string {
  return `${full}.json`;
}

function readScore(full: string): number {
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath(full), "utf8")) as { score?: number };
    const score = Number(raw.score);
    if (Number.isFinite(score) && score > 0) return Math.round(Math.min(1, score) * 1000) / 1000;
  } catch {
    /* optional sidecar */
  }
  return 0;
}

export function resolveHumanShot(outDir: string | undefined, file: string): string | null {
  const normalized = file.replaceAll("\\", "/");
  if (!SHOT.test(normalized)) return null;
  const dir = resolveOutDir(outDir);
  const full = path.resolve(dir, normalized);
  const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!full.startsWith(root)) return null;
  return full;
}

/** Save the live JPEG used for a person hit under recordings/YYYY-MM-DD/humans/. */
export function saveHumanShot(
  outDir: string | undefined,
  jpeg: Buffer,
  score = 0,
  at: Date = new Date(),
): string | null {
  if (!jpeg?.length || !outDir) return null;
  const dir = resolveOutDir(outDir);
  const { day, time } = stampParts(at);
  const folder = path.join(dir, day, "humans");
  fs.mkdirSync(folder, { recursive: true });
  const name = nextShotName(folder, time);
  const full = path.join(folder, name);
  fs.writeFileSync(full, jpeg);
  const amount = Math.max(0, Math.min(1, Number(score) || 0));
  if (amount > 0) {
    fs.writeFileSync(metaPath(full), JSON.stringify({ score: Math.round(amount * 1000) / 1000 }) + "\n");
  }
  return `${day}/humans/${name}`;
}

export function listHumanShots(outDir: string | undefined): HumanShot[] {
  const dir = resolveOutDir(outDir);
  if (!fs.existsSync(dir)) return [];
  const shots: HumanShot[] = [];
  for (const date of fs.readdirSync(dir)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const folder = path.join(dir, date, "humans");
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) continue;
    for (const name of fs.readdirSync(folder)) {
      if (!/^\d{6}(-\d+)?\.jpg$/.test(name)) continue;
      const full = path.join(folder, name);
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size < 64) continue;
      shots.push({
        file: `${date}/humans/${name}`,
        bytes: stat.size,
        score: readScore(full),
        mtimeMs: stat.mtimeMs,
      });
    }
  }
  shots.sort((a, b) => a.file.localeCompare(b.file));
  return shots;
}

export function removeHumanShot(outDir: string | undefined, file: string): boolean {
  const full = resolveHumanShot(outDir, file);
  if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
  fs.rmSync(full, { force: true });
  fs.rmSync(metaPath(full), { force: true });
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
