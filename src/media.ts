import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { appRoot, ffmpegBin } from "./app-root.js";
import { sameLibraryCamera, type LibraryCamera } from "./library-camera.js";
import { clearLiveFlag, clipStillRecording, readOriginMeta, type ClipOrigin, type LiveTrigger } from "./live-record.js";
import { readCctvDay } from "./cctv-day.js";
import { mp4Facts } from "./mp4-time.js";

const CLIP = /^\d{4}-\d{2}-\d{2}\/\d{6}\.mp4$/;
const jobs = new Map<string, Promise<void>>();
const previewErrors = new Map<string, string>();
let currentPreview: { id: string; child: ReturnType<typeof spawn> } | null = null;

export function cancelPreview() {
  const running = currentPreview;
  currentPreview = null;
  if (!running) return;
  jobs.delete(running.id);
  running.child.kill();
}

export interface SavedClip {
  file: string;
  bytes: number;
  seconds: number;
  screens: number;
  origin: ClipOrigin;
  trigger: LiveTrigger | null;
  humanDetected: boolean;
  humanScore: number;
  audio: boolean;
  live: boolean;
  lens: number;
}

export function screenViews(_clip: string): number {
  return 0;
}

function screensBeside(clip: string): string {
  return clip.replace(/\.mp4$/i, ".screens");
}

export function resolveOutDir(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  return path.resolve(trimmed || path.join(appRoot(), "recordings"));
}

export function dayFolder(outDir: string | undefined, day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Choose a day folder");
  const dir = resolveOutDir(outDir);
  const folder = path.resolve(dir, day);
  const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!folder.startsWith(root)) throw new Error("Choose a day folder");
  return folder;
}

export function resolveClip(outDir: string | undefined, file: string): string | null {
  const normalized = file.replaceAll("\\", "/");
  if (!CLIP.test(normalized)) return null;
  const dir = resolveOutDir(outDir);
  const full = path.resolve(dir, normalized);
  const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!full.startsWith(root)) return null;
  return full;
}

const SCREEN_CLIP = /^\d{4}-\d{2}-\d{2}\/\d{6}\.screens\/[1-4]\.mp4$/;

export function resolveDownload(outDir: string | undefined, file: string): string | null {
  const normalized = file.replaceAll("\\", "/");
  const clip = resolveClip(outDir, normalized);
  if (clip) return clip;
  if (!SCREEN_CLIP.test(normalized)) return null;
  const dir = resolveOutDir(outDir);
  const full = path.resolve(dir, normalized);
  const root = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (!full.startsWith(root) || !fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return full;
}

export function pipeDownload(res: http.ServerResponse, file: string) {
  const stat = fs.statSync(file);
  const name = path.basename(file).replace(/[^\w.\-]+/g, "_") || "clip.mp4";
  res.writeHead(200, {
    "content-type": "video/mp4",
    "content-length": stat.size,
    "content-disposition": `attachment; filename="${name}"`,
    "cache-control": "private, no-store",
  });
  fs.createReadStream(file).pipe(res);
}

function wallSeconds(book: ReturnType<typeof readCctvDay>, file: string): number {
  const entry = book.clips.find((clip) => clip.file === file || path.basename(clip.file) === path.basename(file));
  if (!entry) return 0;
  const ms = Date.parse(entry.endedAt) - Date.parse(entry.startedAt);
  if (!Number.isFinite(ms) || ms < 500 || ms > 6 * 60 * 60 * 1000) return 0;
  return ms / 1000;
}

export function listClips(outDir: string | undefined, day?: string, camera?: LibraryCamera): SavedClip[] {
  const dir = resolveOutDir(outDir);
  if (!fs.existsSync(dir)) return [];
  const clips: SavedClip[] = [];
  const dates = day ? [day] : fs.readdirSync(dir);
  for (const date of dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const folder = path.join(dir, date);
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) continue;
    let book: ReturnType<typeof readCctvDay> | null = null;
    for (const name of fs.readdirSync(folder)) {
      if (!/^\d{6}\.mp4$/.test(name)) continue;
      const full = path.join(folder, name);
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size <= 4096) continue;
      const meta = readOriginMeta(full);
      const recording = clipStillRecording(full);
      if (meta.live && !recording) clearLiveFlag(full);
      if (!sameLibraryCamera(meta.cameraId, camera)) continue;
      const facts = mp4Facts(full, stat.size, stat.mtimeMs);
      const file = `${date}/${name}`;
      let seconds = facts.seconds;
      if (seconds < 1) {
        book = book || readCctvDay(folder, date);
        const fromWall = wallSeconds(book, file);
        if (fromWall > 0) seconds = fromWall;
      }
      clips.push({
        file,
        bytes: stat.size,
        seconds: Math.round(seconds),
        screens: screenViews(full),
        origin: meta.origin,
        trigger: meta.trigger,
        humanDetected: meta.humanDetected,
        humanScore: meta.humanScore,
        audio: facts.audio,
        live: recording,
        lens: meta.lens,
      });
    }
  }
  clips.sort((a, b) => a.file.localeCompare(b.file));
  return clips;
}

export async function clipInfo(outDir: string | undefined, file: string): Promise<{ exists: boolean; codec: string; media: string; message: string }> {
  const full = resolveClip(outDir, file);
  const media = mediaUrl(outDir, file);
  if (!full || !fs.existsSync(full) || fs.statSync(full).size <= 4096) {
    return { exists: false, codec: "", media, message: "That clip is not ready yet." };
  }
  return { exists: true, codec: await codecName(full), media, message: "" };
}

export async function previewStatus(outDir: string | undefined, file: string): Promise<{ ready: boolean; url: string; message: string }> {
  const full = resolveClip(outDir, file);
  if (!full || !fs.existsSync(full) || fs.statSync(full).size <= 4096) {
    return { ready: false, url: "", message: "That clip is not ready yet." };
  }
  const stat = fs.statSync(full);
  const id = createHash("sha256").update(`${full}\0${stat.size}\0${stat.mtimeMs}`).digest("hex").slice(0, 32);
  const dest = path.join(appRoot(), "runtime", "previews", `${id}.mp4`);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 4096) {
    return { ready: true, url: `/preview/${id}.mp4`, message: "" };
  }
  const failed = previewErrors.get(id);
  if (failed) return { ready: false, url: "", message: failed };
  if (currentPreview && currentPreview.id !== id) cancelPreview();
  if (!jobs.has(id)) {
    const job = transcode(id, full, dest)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Could not prepare the clip.";
        if (message !== "stopped") previewErrors.set(id, message);
      })
      .finally(() => jobs.delete(id));
    jobs.set(id, job);
  }
  await Promise.race([jobs.get(id), new Promise((resolve) => setTimeout(resolve, 400))]);
  const message = previewErrors.get(id);
  if (message) return { ready: false, url: "", message };
  if (fs.existsSync(dest) && fs.statSync(dest).size > 4096) {
    return { ready: true, url: `/preview/${id}.mp4`, message: "" };
  }
  return { ready: false, url: "", message: "Preparing a copy this browser can play." };
}

export function previewFile(id: string): string | null {
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  const full = path.join(appRoot(), "runtime", "previews", `${id}.mp4`);
  if (!fs.existsSync(full)) return null;
  return full;
}

export function pipeFile(req: http.IncomingMessage, res: http.ServerResponse, file: string) {
  const stat = fs.statSync(file);
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, {
      "content-type": "video/mp4",
      "content-length": stat.size,
      "accept-ranges": "bytes",
      "cache-control": "private",
    });
    fs.createReadStream(file).pipe(res);
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    res.writeHead(416, { "content-range": `bytes */${stat.size}` });
    res.end();
    return;
  }
  const start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : stat.size - 1;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= stat.size || end < start) {
    res.writeHead(416, { "content-range": `bytes */${stat.size}` });
    res.end();
    return;
  }
  end = Math.min(end, stat.size - 1);
  res.writeHead(206, {
    "content-type": "video/mp4",
    "content-length": end - start + 1,
    "content-range": `bytes ${start}-${end}/${stat.size}`,
    "accept-ranges": "bytes",
    "cache-control": "private",
  });
  fs.createReadStream(file, { start, end }).pipe(res);
}

function mediaUrl(outDir: string | undefined, file: string): string {
  return `/media?${new URLSearchParams({ file: file.replaceAll("\\", "/"), outDir: outDir ?? "" })}`;
}

function codecName(file: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(ffmpegBin(), ["-hide_banner", "-i", file], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let text = "";
    child.stderr.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    child.on("error", () => resolve(""));
    child.on("close", () => {
      const found = /Video:\s+([a-z0-9]+)/i.exec(text);
      resolve(found?.[1]?.toLowerCase() ?? "");
    });
  });
}

function transcode(id: string, source: string, dest: string): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const partial = `${dest}.partial.mp4`;
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin(), [
      "-y", "-hide_banner", "-loglevel", "error",
      "-i", source,
      "-vf", "scale=960:-2",
      "-c:a", "aac", "-b:a", "64k",
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", "28",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      partial,
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    currentPreview = { id, child };
    let error = "";
    child.stderr.on("data", (chunk: Buffer) => {
      error += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (currentPreview?.child === child) currentPreview = null;
      if (code !== 0) {
        fs.rmSync(partial, { force: true });
        reject(new Error(code === null ? "stopped" : error.trim() || `ffmpeg exited ${code}`));
        return;
      }
      fs.renameSync(partial, dest);
      resolve();
    });
  });
}
