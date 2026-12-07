import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { appRoot, ffmpegBin } from "./app-root.js";
import { pipeFile, resolveClip } from "./media.js";
import { pauseThumbs, resumeThumbs } from "./thumb.js";

let active: { id: string; child: ChildProcess; done: boolean } | null = null;
let playEpoch = 0;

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

function remuxFast(source: string, dest: string) {
  const partial = `${dest}.fast.mp4`;
  fs.rmSync(partial, { force: true });
  const child = spawn(ffmpegBin(), [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", source,
    "-c", "copy",
    "-movflags", "+faststart",
    partial,
  ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  child.on("error", () => {
    fs.rmSync(partial, { force: true });
    fs.rmSync(source, { force: true });
  });
  child.on("close", (code) => {
    const ready = code === 0 && fs.existsSync(partial) && fs.statSync(partial).size > 4096 && !isFragmentedMp4(partial);
    if (ready) fs.renameSync(partial, dest);
    fs.rmSync(partial, { force: true });
    fs.rmSync(source, { force: true });
  });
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
  if (fs.existsSync(dest) && fs.statSync(dest).size > 4096 && !isFragmentedMp4(dest)) {
    pipeFile(req, res, dest);
    return;
  }
  if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });

  const start = Number.isFinite(startSeconds) && startSeconds > 0.2 ? Math.min(startSeconds, 6 * 60 * 60) : 0;
  stopActive();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const capturePath = `${dest}.capturing.mp4`;
  fs.rmSync(capturePath, { force: true });
  const capture = fs.createWriteStream(capturePath);
  capture.on("error", () => undefined);
  /* Pacing the read (-readrate) held the first frames of a full-size HEVC clip for
     over a second, so the picture sat on Starting playback. Two threads keep the
     encode off the rest of the CPUs, and the previous encode is killed on the next open. */
  const epoch = ++playEpoch;
  pauseThumbs();
  const child = spawn(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error",
    "-threads", "2",
    "-probesize", "1048576",
    "-analyzeduration", "0",
    "-fflags", "nobuffer+genpts+discardcorrupt",
    ...(start ? ["-ss", start.toFixed(3)] : []),
    "-i", full,
    "-map", "0:v:0",
    "-map", "0:a:0?",
    "-vf", "scale=640:-2:flags=fast_bilinear",
    "-c:a", "aac", "-b:a", "64k",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-threads", "2",
    "-crf", "28",
    "-pix_fmt", "yuv420p",
    "-g", "12",
    "-x264-params", "keyint=12:min-keyint=1:scenecut=0",
    "-flush_packets", "1",
    "-muxdelay", "0",
    "-muxpreload", "0",
    "-f", "mp4",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "-frag_duration", "100000",
    "pipe:1",
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const running = { id, child, done: false };
  active = running;
  const hub = new PassThrough();
  child.stdout?.on("error", () => {
    if (!running.done) child.kill("SIGKILL");
  });
  child.stdout?.pipe(hub);
  hub.pipe(capture);
  hub.on("error", () => {
    if (!running.done) child.kill("SIGKILL");
  });
  let error = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    error = (error + chunk.toString()).slice(-400);
  });
  const finish = (code: number | null) => {
    if (running.done) return;
    running.done = true;
    if (active === running) active = null;
    if (playEpoch === epoch) resumeThumbs();
    if (!res.writableEnded) res.end();
    if (code && code !== 0 && code !== 255 && error) console.error(error.trim());
  };
  const stop = () => {
    if (!running.done) child.kill("SIGKILL");
  };
  child.on("error", () => finish(1));
  /* One encode while the clip is open. A finished play is remuxed, not decoded again. */
  child.on("close", (code) => {
    finish(code);
    capture.end(() => {
      if (code === 0) remuxFast(capturePath, dest);
      else fs.rmSync(capturePath, { force: true });
    });
  });
  res.on("close", stop);
  res.on("error", stop);
  try {
    res.writeHead(200, {
      "content-type": "video/mp4",
      "cache-control": "no-store",
    });
    hub.pipe(res);
  } catch {
    stop();
    finish(1);
  }
}
