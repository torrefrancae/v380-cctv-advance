import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { appRoot, ffmpegBin } from "./app-root.js";
import { pipeFile, resolveClip } from "./media.js";

let active: { id: string; child: ChildProcess; done: boolean } | null = null;
const progressiveJobs = new Map<string, Promise<void>>();

function stopActive() {
  const running = active;
  active = null;
  if (!running || running.done) return;
  running.child.kill("SIGKILL");
}

function previewId(full: string, stat: fs.Stats): string {
  return createHash("sha256").update(`${full}\0${stat.size}\0${stat.mtimeMs}`).digest("hex").slice(0, 32);
}

/* Fragmented MP4 (moof) makes Chrome issue dozens of Range probes — 5–10s of black. */
function isFragmentedMp4(file: string): boolean {
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(8192);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return buf.subarray(0, read).includes(Buffer.from("moof"));
  } catch {
    return false;
  }
}

function buildProgressive(source: string, dest: string): Promise<void> {
  const existing = progressiveJobs.get(dest);
  if (existing) return existing;
  const job = new Promise<void>((resolve, reject) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const partial = `${dest}.fast.mp4`;
    fs.rmSync(partial, { force: true });
    const child = spawn(ffmpegBin(), [
      "-hide_banner", "-loglevel", "error",
      "-i", source,
      "-vf", "scale=640:-2",
      "-c:a", "aac", "-b:a", "64k",
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", "28",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      "-y",
      partial,
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let error = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      error = (error + chunk.toString()).slice(-400);
    });
    child.on("error", (err) => {
      fs.rmSync(partial, { force: true });
      reject(err);
    });
    child.on("close", (code) => {
      if (code === 0 && fs.existsSync(partial) && fs.statSync(partial).size > 4096) {
        fs.renameSync(partial, dest);
        resolve();
        return;
      }
      fs.rmSync(partial, { force: true });
      reject(new Error(error.trim() || "Could not build progressive preview"));
    });
  }).finally(() => {
    progressiveJobs.delete(dest);
  });
  progressiveJobs.set(dest, job);
  return job;
}

function warmProgressive(full: string, dest: string) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 4096 && !isFragmentedMp4(dest)) return;
  void buildProgressive(full, dest).catch(() => undefined);
}

export function streamPlay(req: IncomingMessage, res: ServerResponse, outDir: string | undefined, file: string, startSeconds = 0) {
  const full = resolveClip(outDir, file);
  if (!full || !fs.existsSync(full) || fs.statSync(full).size <= 4096) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Clip not found" }));
    return;
  }
  const stat = fs.statSync(full);
  const id = previewId(full, stat);
  const dest = path.join(appRoot(), "runtime", "previews", `${id}.mp4`);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 4096) {
    if (isFragmentedMp4(dest)) {
      /* Old frag caches cause Range thrash — rebuild progressive and stream for now. */
      fs.rmSync(dest, { force: true });
      warmProgressive(full, dest);
    } else {
      pipeFile(req, res, dest);
      return;
    }
  } else {
    warmProgressive(full, dest);
  }

  const start = Number.isFinite(startSeconds) && startSeconds > 0.2 ? Math.min(startSeconds, 6 * 60 * 60) : 0;
  stopActive();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const child = spawn(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error",
    "-fflags", "nobuffer",
    ...(start ? ["-ss", start.toFixed(3)] : []),
    "-i", full,
    "-vf", "scale=640:-2",
    "-c:a", "aac", "-b:a", "64k",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-crf", "28",
    "-pix_fmt", "yuv420p",
    "-g", "12",
    "-f", "mp4",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "pipe:1",
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const running = { id, child, done: false };
  active = running;
  const hub = new PassThrough();
  child.stdout?.pipe(hub);
  res.writeHead(200, {
    "content-type": "video/mp4",
    "cache-control": "no-store",
  });
  hub.pipe(res);
  let error = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    error = (error + chunk.toString()).slice(-400);
  });
  const finish = (code: number | null) => {
    if (running.done) return;
    running.done = true;
    if (active === running) active = null;
    if (!res.writableEnded) res.end();
    if (code && code !== 0 && code !== 255 && error) console.error(error.trim());
  };
  child.on("error", () => finish(1));
  child.on("close", (code) => finish(code));
  res.on("close", () => {
    if (!running.done) child.kill("SIGKILL");
  });
}
