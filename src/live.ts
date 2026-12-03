import { spawn, type ChildProcess } from "node:child_process";
import type { ServerResponse } from "node:http";
import { ffmpegBin } from "./app-root.js";
import { LiveRecorder } from "./live-record.js";
import { isLiveRecordEnabled, readLiveSettings, type LiveRecordMode } from "./live-settings.js";
import { MotionDetector } from "./motion.js";
import { decryptVideo, login, mediaKey, openCamera, type CameraConfig, type CameraSocket } from "./session.js";

const VIDEO_TYPES = new Set([0, 1, 40, 41, 50, 51, 52, 53]);
const MOTION_WIDTH = 160;
const MOTION_HEIGHT = 90;

let stopCurrent: (() => void) | null = null;

interface LiveSession {
  outDir: string;
  mode: LiveRecordMode;
  recorder: LiveRecorder | null;
  motion: MotionDetector | null;
}

let session: LiveSession | null = null;

export function stopLive() {
  stopCurrent?.();
  stopCurrent = null;
}

export function liveMotionPercent(): number {
  if (!session?.motion || session.mode !== "motion") return 0;
  return session.motion.lastSample().percent;
}

export async function applyLiveRecordPreference(): Promise<LiveRecordMode> {
  const current = session;
  const settings = readLiveSettings();
  if (!current?.outDir) return settings.mode;
  current.mode = settings.mode;
  if (settings.mode === "off") {
    if (current.recorder) {
      const saving = current.recorder;
      current.recorder = null;
      await saving.stop();
    }
    current.motion = null;
    return settings.mode;
  }
  if (!current.recorder) {
    current.recorder = new LiveRecorder(current.outDir, settings.mode);
  } else {
    current.recorder.setMode(settings.mode);
  }
  if (settings.mode === "motion") {
    if (!current.motion) {
      current.motion = new MotionDetector(settings.motionSensitivity, settings.motionMinPercent);
    } else {
      current.motion.setSensitivity(settings.motionSensitivity);
      current.motion.setMinPercent(settings.motionMinPercent);
    }
    current.motion.resize(MOTION_WIDTH, MOTION_HEIGHT);
    current.recorder?.applyMotionRules();
  } else {
    current.motion = null;
  }
  return settings.mode;
}

function startCode(data: Buffer): number {
  const long = data.indexOf(Buffer.from([0, 0, 0, 1]));
  const short = data.indexOf(Buffer.from([0, 0, 1]));
  if (long >= 0 && (short < 0 || long <= short)) return long;
  return short;
}

async function openLive(config: CameraConfig): Promise<{ socket: CameraSocket; key: Buffer }> {
  const sessionLogin = await login(config);
  const socket = await openCamera(config.host, config.port, 8000);
  const request = Buffer.alloc(256);
  request.writeUInt32LE(301, 0);
  request.writeUInt32LE(config.deviceId, 4);
  request.writeUInt16LE(15, 12);
  request.writeUInt32LE(sessionLogin.ticket, 14);
  request.writeUInt32LE(0x1001, 22);
  await socket.write(request);
  const reply = await socket.read(32);
  const command = reply.readUInt32LE(0);
  const result = reply.readInt32LE(4);
  if (command !== 401 || (result !== 1001 && result !== 402)) {
    socket.close();
    throw new Error(`camera refused the live picture (${command}/${result})`);
  }
  request.writeUInt32LE(303, 0);
  request.writeInt32LE(result, 4);
  void socket.write(request).catch(() => undefined);
  return { socket, key: mediaKey(sessionLogin.ticket) };
}

async function writeFrames(
  socket: CameraSocket,
  key: Buffer,
  viewChild: ChildProcess,
  motionChild: ChildProcess | null,
  signal: AbortSignal,
  activeSession: LiveSession,
) {
  const viewStdin = viewChild.stdin;
  const motionStdin = motionChild?.stdin || null;
  if (!viewStdin) return;
  let assembled = Buffer.alloc(0);
  let pending = -1;
  while (!signal.aborted) {
    const header = await socket.read(12);
    if (header[0] !== 0x7f) continue;
    const total = header.readUInt16LE(3);
    const current = header.readUInt16LE(5);
    const length = header.readUInt16LE(7);
    const type = header[1];
    if (length > 65535) throw new Error("live picture packet was too large");
    const payload = length ? await socket.read(length) : Buffer.alloc(0);
    if (pending !== type) {
      assembled = Buffer.alloc(0);
      pending = type;
    }
    assembled = Buffer.concat([assembled, payload]);
    if (!total || current !== total - 1) continue;
    const frame = assembled;
    assembled = Buffer.alloc(0);
    pending = -1;
    if (!VIDEO_TYPES.has(type) || frame.length <= 12) continue;
    const decoded = decryptVideo(frame.subarray(12), key);
    const at = startCode(decoded);
    if (at < 0) continue;
    const nal = decoded.subarray(at);
    activeSession.recorder?.write(nal);
    if (motionStdin && !motionStdin.destroyed) motionStdin.write(nal);
    if (!viewStdin.write(nal)) await new Promise((resolve) => viewStdin.once("drain", resolve));
  }
}

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

/* Keep only the newest pictures. A full browser buffer used to drop a frame halfway and the picture stayed on the last whole one. */
function publishJpegs(child: ChildProcess, res: ServerResponse, signal: AbortSignal) {
  let pending = Buffer.alloc(0);
  const queue: Buffer[] = [];
  let pumping = false;
  const pump = () => {
    if (pumping || signal.aborted || res.writableEnded) return;
    const jpeg = queue.shift();
    if (!jpeg) return;
    pumping = true;
    const packet = Buffer.concat([
      Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
      jpeg,
      Buffer.from("\r\n"),
    ]);
    const flushed = res.write(packet);
    const next = () => {
      res.off("drain", next);
      res.off("close", next);
      pumping = false;
      if (!signal.aborted && !res.writableEnded) pump();
    };
    if (flushed) next();
    else {
      res.once("drain", next);
      res.once("close", next);
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > 6_000_000) {
      const at = pending.lastIndexOf(SOI);
      pending = at >= 0 ? pending.subarray(at) : Buffer.alloc(0);
    }
    for (;;) {
      const start = pending.indexOf(SOI);
      if (start < 0) {
        pending = Buffer.alloc(0);
        break;
      }
      if (start > 0) pending = pending.subarray(start);
      const end = pending.indexOf(EOI, 2);
      if (end < 0) break;
      queue.push(Buffer.from(pending.subarray(0, end + 2)));
      pending = pending.subarray(end + 2);
      if (queue.length > 2) queue.shift();
    }
    pump();
  });
}

function attachMotionReader(child: ChildProcess, activeSession: LiveSession) {
  const need = MOTION_WIDTH * MOTION_HEIGHT;
  let pending = Buffer.alloc(0);
  child.stdout?.on("data", (chunk: Buffer) => {
    if (!activeSession.motion || activeSession.mode !== "motion") {
      pending = Buffer.alloc(0);
      return;
    }
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= need) {
      const frame = pending.subarray(0, need);
      pending = pending.subarray(need);
      const sample = activeSession.motion.ingest(frame);
      if (sample.motion) activeSession.recorder?.noteMotion(sample.percent);
    }
    if (pending.length > need * 8) pending = pending.subarray(pending.length - need);
  });
}

function spawnViewFfmpeg(): ChildProcess {
  return spawn(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error",
    "-fflags", "nobuffer", "-flags", "low_delay",
    "-probesize", "32", "-analyzeduration", "0",
    "-f", "hevc", "-i", "pipe:0",
    "-an", "-vf", "scale=640:-2,fps=8",
    "-q:v", "7",
    "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
  ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

function spawnMotionFfmpeg(): ChildProcess {
  return spawn(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error",
    "-fflags", "nobuffer", "-flags", "low_delay",
    "-probesize", "32", "-analyzeduration", "0",
    "-f", "hevc", "-i", "pipe:0",
    "-an",
    "-vf", `fps=4,scale=${MOTION_WIDTH}:${MOTION_HEIGHT},format=gray`,
    "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
  ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

/* One live picture at a time. A new request, or Close, stops the previous one. */
export async function streamLive(
  config: CameraConfig,
  res: ServerResponse,
  close: AbortSignal,
  outDir?: string,
): Promise<void> {
  stopLive();
  const controller = new AbortController();
  const stop = () => controller.abort();
  stopCurrent = stop;
  close.addEventListener("abort", stop);
  let socket: CameraSocket | null = null;
  let viewChild: ChildProcess | null = null;
  let motionChild: ChildProcess | null = null;
  const settings = readLiveSettings();
  const activeSession: LiveSession = {
    outDir: outDir || "",
    mode: settings.mode,
    recorder: outDir && settings.mode !== "off" ? new LiveRecorder(outDir, settings.mode) : null,
    motion: settings.mode === "motion"
      ? new MotionDetector(settings.motionSensitivity, settings.motionMinPercent)
      : null,
  };
  activeSession.motion?.resize(MOTION_WIDTH, MOTION_HEIGHT);
  session = activeSession;
  let stopped = false;
  const halt = () => {
    if (stopped) return;
    stopped = true;
    socket?.close();
    if (viewChild && viewChild.exitCode === null) viewChild.kill("SIGKILL");
    if (motionChild && motionChild.exitCode === null) motionChild.kill("SIGKILL");
    if (!res.writableEnded) res.end();
  };
  controller.signal.addEventListener("abort", halt);
  if (controller.signal.aborted) {
    halt();
    return;
  }
  const opened = await openLive(config);
  socket = opened.socket;
  const key = opened.key;
  if (controller.signal.aborted) {
    halt();
    return;
  }
  socket.idle(15000);
  viewChild = spawnViewFfmpeg();
  let ffmpegError = "";
  viewChild.stderr?.on("data", (chunk: Buffer) => {
    ffmpegError = (ffmpegError + chunk.toString()).slice(-500);
  });
  viewChild.on("close", (code) => {
    if (code && code !== 255 && ffmpegError) console.error(ffmpegError.trim());
  });
  if (outDir) {
    motionChild = spawnMotionFfmpeg();
    motionChild.stderr?.on("data", () => undefined);
    motionChild.on("error", () => undefined);
    attachMotionReader(motionChild, activeSession);
  }
  res.writeHead(200, {
    "content-type": "multipart/x-mixed-replace; boundary=frame",
    "cache-control": "no-store, no-cache",
    connection: "close",
  });
  res.flushHeaders();
  publishJpegs(viewChild, res, controller.signal);
  viewChild.on("close", halt);
  try {
    await writeFrames(socket, key, viewChild, motionChild, controller.signal, activeSession);
  } catch {
    /* The camera or the browser closed the picture. */
  } finally {
    const saving = activeSession.recorder;
    activeSession.recorder = null;
    activeSession.motion = null;
    if (session === activeSession) session = null;
    halt();
    if (saving) await saving.stop();
    close.removeEventListener("abort", stop);
    if (stopCurrent === stop) stopCurrent = null;
  }
}
