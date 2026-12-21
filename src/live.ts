import { spawn, type ChildProcess } from "node:child_process";
import type { ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import { ffmpegBin } from "./app-root.js";
import { detectHumanInJpeg, lastHumanDetect, warmHumanDetect } from "./human-detect.js";
import { saveHumanShot } from "./human-shots.js";
import { LiveRecorder } from "./live-record.js";
import { isLiveRecordEnabled, readLiveSettings, type LiveRecordMode } from "./live-settings.js";
import { MotionDetector } from "./motion.js";
import { closeLiveAudio, livePcm, publishLivePcm } from "./live-audio.js";
import { probeRtsp, rtspUrl, spawnRtspPull, type RtspCodec } from "./rtsp.js";
import { decryptVideo, login, mediaKey, openCamera, type CameraConfig, type CameraSocket } from "./session.js";
import { stopTalk, type TalkAuth } from "./talk.js";

const VIDEO_TYPES = new Set([0, 1, 40, 41, 50, 51, 52, 53]);
const MOTION_WIDTH = 160;
const MOTION_HEIGHT = 90;

interface LiveSession {
  outDir: string;
  mode: LiveRecordMode;
  recorders: LiveRecorder[];
  motion: MotionDetector | null;
  bands: MotionDetector[];
  lensCount: number;
  cameraId: number;
  videoFormat: "hevc" | "h264";
}

function stackedLenses(config: CameraConfig): number {
  if (config.protocol === "rtsp" || config.lenses === 1) return 1;
  const saved = Number(config.lenses);
  return saved >= 2 && saved <= 4 ? saved : 3;
}

function lensRecorders(outDir: string, mode: LiveRecordMode, videoFormat: "hevc" | "h264", cameraId: number, lensCount: number): LiveRecorder[] {
  if (!outDir || mode === "off") return [];
  return Array.from({ length: Math.max(1, lensCount) }, (_, index) => (
    new LiveRecorder(outDir, mode, videoFormat, cameraId, lensCount, lensCount > 1 ? index + 1 : 0)
  ));
}

async function stopRecorders(current: LiveSession) {
  const saving = current.recorders;
  current.recorders = [];
  for (const recorder of saving) await recorder.stop();
}

function bandDetectors(count: number, settings: ReturnType<typeof readLiveSettings>): MotionDetector[] {
  return Array.from({ length: count }, () => {
    const detector = new MotionDetector(settings.motionSensitivity, settings.motionMinPercent);
    detector.resize(MOTION_WIDTH, MOTION_HEIGHT);
    return detector;
  });
}

let session: LiveSession | null = null;

export function stopLive(deviceId?: number) {
  const list = deviceId == null ? [...hubs.values()] : [hubs.get(deviceId)].filter((item): item is LiveHub => Boolean(item));
  for (const active of list) {
    hubs.delete(active.deviceId);
    if (active.idleTimer) clearTimeout(active.idleTimer);
    active.controller.abort();
  }
}

export function liveMotionPercent(): number {
  if (!session || session.mode !== "motion") return 0;
  const samples = (session.bands.length ? session.bands : session.motion ? [session.motion] : []).map((item) => item.lastSample().percent);
  return samples.length ? Math.max(...samples) : 0;
}

export function liveHumanDetect() {
  return lastHumanDetect();
}

export function liveLensMotion(): Array<{ cameraId: number; lens: number; percent: number; motion: boolean }> {
  const rows: Array<{ cameraId: number; lens: number; percent: number; motion: boolean }> = [];
  for (const hub of hubs.values()) {
    const current = hub.activeSession;
    const floor = readLiveSettings().motionMinPercent;
    current.bands.forEach((detector, index) => {
      const percent = detector.lastSample().percent;
      rows.push({
        cameraId: hub.deviceId,
        lens: index + 1,
        percent,
        motion: percent > floor,
      });
    });
  }
  return rows;
}

export function liveTalkAuth(): TalkAuth | null {
  for (const active of hubs.values()) {
    if (!active.talk) continue;
    return { config: active.config, ticket: active.talk.ticket, version: active.talk.version, key: active.talk.key };
  }
  return null;
}

export async function applyLiveRecordPreference(): Promise<LiveRecordMode> {
  const settings = readLiveSettings();
  const sessions = [...hubs.values()].map((item) => item.activeSession);
  if (!sessions.length) return settings.mode;
  for (const current of sessions) await applySessionPreference(current, settings);
  return settings.mode;
}

async function applySessionPreference(current: LiveSession, settings: ReturnType<typeof readLiveSettings>): Promise<void> {
  if (!current.outDir) return;
  current.mode = settings.mode;
  if (settings.mode === "off") {
    await stopRecorders(current);
    current.motion = null;
    current.bands = [];
    return;
  }
  if (current.recorders.length !== current.lensCount) {
    await stopRecorders(current);
    current.recorders = lensRecorders(current.outDir, settings.mode, current.videoFormat, current.cameraId, current.lensCount);
  } else {
    for (const recorder of current.recorders) recorder.setMode(settings.mode);
  }
  if (settings.mode === "motion" || current.lensCount > 1) {
    if (current.bands.length !== current.lensCount) current.bands = bandDetectors(current.lensCount, settings);
    for (const detector of current.bands) {
      detector.setSensitivity(settings.motionSensitivity);
      detector.setMinPercent(settings.motionMinPercent);
    }
    current.motion = current.bands[0] || null;
    for (const recorder of current.recorders) recorder.applyMotionRules();
  } else {
    current.motion = null;
    current.bands = [];
  }
}

function startCode(data: Buffer): number {
  const long = data.indexOf(Buffer.from([0, 0, 0, 1]));
  const short = data.indexOf(Buffer.from([0, 0, 1]));
  if (long >= 0 && (short < 0 || long <= short)) return long;
  return short;
}

async function openLive(config: CameraConfig): Promise<{ socket: CameraSocket; key: Buffer; ticket: number; version: number }> {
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
  return { socket, key: mediaKey(sessionLogin.ticket), ticket: sessionLogin.ticket, version: sessionLogin.version };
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
    if (type === 22) {
      if (frame.length > 12) {
        const pcm = livePcm(frame.subarray(12), key, activeSession.cameraId);
        if (pcm) for (const recorder of activeSession.recorders) recorder.writeAudio(pcm);
      }
      continue;
    }
    if (!VIDEO_TYPES.has(type) || frame.length <= 12) continue;
    const decoded = decryptVideo(frame.subarray(12), key);
    const at = startCode(decoded);
    if (at < 0) continue;
    const nal = decoded.subarray(at);
    for (const recorder of activeSession.recorders) recorder.write(nal);
    if (motionStdin && !motionStdin.destroyed) motionStdin.write(nal);
    if (!viewStdin.write(nal)) await new Promise((resolve) => viewStdin.once("drain", resolve));
  }
}

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const HUB_IDLE_MS = 1500;

interface LiveViewer {
  res: ServerResponse;
  signal: AbortSignal;
  queue: Buffer[];
  pumping: boolean;
}

interface LiveHub {
  deviceId: number;
  config: CameraConfig;
  outDir: string;
  controller: AbortController;
  socket: CameraSocket | null;
  viewChild: ChildProcess | null;
  motionChild: ChildProcess | null;
  activeSession: LiveSession;
  viewers: Set<LiveViewer>;
  lastJpeg: Buffer | null;
  talk: { ticket: number; version: number; key: Buffer } | null;
  ready: Promise<void>;
  running: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const hubs = new Map<number, LiveHub>();

function currentHub(active: LiveHub): boolean {
  return hubs.get(active.deviceId) === active;
}

function jpegPacket(jpeg: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
    jpeg,
    Buffer.from("\r\n"),
  ]);
}

function pumpViewer(viewer: LiveViewer) {
  if (viewer.pumping || viewer.signal.aborted || viewer.res.writableEnded) return;
  const jpeg = viewer.queue.shift();
  if (!jpeg) return;
  viewer.pumping = true;
  const flushed = viewer.res.write(jpegPacket(jpeg));
  const next = () => {
    viewer.res.off("drain", next);
    viewer.res.off("close", next);
    viewer.pumping = false;
    if (!viewer.signal.aborted && !viewer.res.writableEnded) pumpViewer(viewer);
  };
  if (flushed) next();
  else {
    viewer.res.once("drain", next);
    viewer.res.once("close", next);
  }
}

function broadcastJpeg(active: LiveHub, jpeg: Buffer) {
  active.lastJpeg = jpeg;
  for (const viewer of active.viewers) {
    /* One frame waiting. A backlog is what makes the picture pause, then run fast. */
    viewer.queue.length = 0;
    viewer.queue.push(jpeg);
    pumpViewer(viewer);
  }
}

function attachViewPublisher(child: ChildProcess, active: LiveHub) {
  let pending = Buffer.alloc(0);
  child.stdout?.on("data", (chunk: Buffer) => {
    if (!currentHub(active)) return;
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > 1_500_000) {
      const at = pending.lastIndexOf(SOI);
      pending = at >= 0 ? pending.subarray(at) : Buffer.alloc(0);
    }
    let latest: Buffer | null = null;
    for (;;) {
      const start = pending.indexOf(SOI);
      if (start < 0) {
        pending = Buffer.alloc(0);
        break;
      }
      if (start > 0) pending = pending.subarray(start);
      const end = pending.indexOf(EOI, 2);
      if (end < 0) break;
      latest = Buffer.from(pending.subarray(0, end + 2));
      pending = pending.subarray(end + 2);
    }
    if (latest) broadcastJpeg(active, latest);
  });
}

function maybeRunHumanDetect(active: LiveHub, activeSession: LiveSession, motionPercent: number) {
  const settings = readLiveSettings();
  if (!settings.humanDetectEnabled || activeSession.mode !== "motion") return;
  if (motionPercent <= settings.motionMinPercent) return;
  const recorders = activeSession.recorders;
  const lead = recorders[0];
  if (!lead) return;
  if (!lead.takeHumanScanSlot(settings.humanDetectIntervalSeconds)) return;
  const jpeg = active.lastJpeg;
  if (!jpeg?.length) return;
  void detectHumanInJpeg(jpeg).then((result) => {
    if (!currentHub(active)) return;
    if (!result.found) {
      for (const recorder of recorders) recorder.clearHumanVisible();
      return;
    }
    const moving = recorders.filter((recorder) => recorder.status().motion);
    const targets = moving.length ? moving : recorders;
    for (const recorder of targets) recorder.confirmHuman(result.score);
    const outDir = active.outDir || activeSession.outDir;
    if (!outDir) return;
    const saved = saveHumanShot(outDir, jpeg, result.score, new Date(), lead.humanGroup(), active.config.deviceId);
    if (saved?.group) for (const recorder of targets) recorder.setHumanGroup(saved.group);
  });
}

function attachMotionReader(stream: Readable | null, active: LiveHub, activeSession: LiveSession) {
  if (!stream) return;
  const bands = Math.max(1, activeSession.lensCount);
  const bandBytes = MOTION_WIDTH * MOTION_HEIGHT;
  const need = bandBytes * bands;
  let pending = Buffer.alloc(0);
  stream.on("data", (chunk: Buffer) => {
    if (!activeSession.bands.length) {
      pending = Buffer.alloc(0);
      return;
    }
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= need) {
      const frame = pending.subarray(0, need);
      pending = pending.subarray(need);
      let bestPercent = 0;
      for (let index = 0; index < bands; index += 1) {
        const detector = activeSession.bands[index];
        if (!detector) continue;
        const sample = detector.ingest(frame.subarray(index * bandBytes, (index + 1) * bandBytes));
        const recorder = activeSession.recorders[index] || activeSession.recorders[0];
        recorder?.noteLens(index + 1, sample.percent);
        if (activeSession.mode === "motion") recorder?.sampleMotion(sample.percent, index + 1);
        if (sample.percent > bestPercent) bestPercent = sample.percent;
      }
      if (activeSession.mode === "motion") maybeRunHumanDetect(active, activeSession, bestPercent);
    }
    if (pending.length > need * 8) pending = pending.subarray(pending.length - need);
  });
}

function spawnViewFfmpeg(): ChildProcess {
  return spawn(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error",
    /* Stamp frames when they arrive, so a stall does not play back as a fast burst. */
    "-use_wallclock_as_timestamps", "1",
    "-fflags", "nobuffer+discardcorrupt",
    "-flags", "low_delay",
    "-probesize", "32", "-analyzeduration", "0",
    "-f", "hevc", "-i", "pipe:0",
    "-an", "-vf", "scale=640:-2,fps=8",
    "-q:v", "7",
    "-fps_mode", "drop",
    "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
  ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

function spawnMotionFfmpeg(bands = 1): ChildProcess {
  const height = MOTION_HEIGHT * Math.max(1, bands);
  return spawn(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error",
    "-fflags", "nobuffer", "-flags", "low_delay",
    "-probesize", "32", "-analyzeduration", "0",
    "-f", "hevc", "-i", "pipe:0",
    "-an",
    "-vf", `fps=4,scale=${MOTION_WIDTH}:${height},format=gray`,
    "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
  ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

function clearHubIdle(active: LiveHub) {
  if (!active.idleTimer) return;
  clearTimeout(active.idleTimer);
  active.idleTimer = null;
}

function pipeAt(child: ChildProcess, index: number): Readable | null {
  const pipe = child.stdio[index];
  return pipe && typeof (pipe as Readable).on === "function" ? pipe as Readable : null;
}

function drain(stream: Readable | null, write: (chunk: Buffer) => void) {
  stream?.on("data", (chunk: Buffer) => write(chunk));
  stream?.on("error", () => undefined);
}

async function runRtsp(
  active: LiveHub,
  config: CameraConfig,
  codec: RtspCodec,
  markReady: () => void,
  markFailed: (error: unknown) => void,
) {
  if (active.controller.signal.aborted || !currentHub(active)) {
    markFailed(new Error("Live picture stopped before it opened"));
    return;
  }
  const child = spawnRtspPull(rtspUrl(config), codec, Boolean(active.outDir));
  active.viewChild = child;
  let ffmpegError = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    ffmpegError = (ffmpegError + chunk.toString()).slice(-500);
  });
  child.on("close", (code) => {
    if (code && code !== 255 && ffmpegError) console.error(ffmpegError.trim());
    if (currentHub(active)) stopLive(active.deviceId);
  });
  child.on("error", (error) => markFailed(error));
  attachViewPublisher(child, active);
  if (active.outDir) {
    attachMotionReader(pipeAt(child, 3), active, active.activeSession);
    drain(pipeAt(child, 4), (chunk) => {
      for (const recorder of active.activeSession.recorders) recorder.write(chunk);
    });
    if (active.activeSession.mode === "motion") warmHumanDetect();
  }
  drain(pipeAt(child, active.outDir ? 5 : 3), (chunk) => {
    publishLivePcm(chunk, active.deviceId);
    for (const recorder of active.activeSession.recorders) recorder.writeAudio(chunk);
  });
  if (active.controller.signal.aborted || !currentHub(active)) {
    markFailed(new Error("Live picture stopped before it opened"));
    return;
  }
  markReady();
  await new Promise<void>((resolve) => {
    if (active.controller.signal.aborted) {
      resolve();
      return;
    }
    active.controller.signal.addEventListener("abort", () => resolve(), { once: true });
    child.on("close", () => resolve());
  });
}

function scheduleHubIdle(active: LiveHub) {
  clearHubIdle(active);
  if (active.viewers.size > 0 || !currentHub(active)) return;
  active.idleTimer = setTimeout(() => {
    if (!currentHub(active) || active.viewers.size > 0) return;
    stopLive(active.deviceId);
  }, HUB_IDLE_MS);
}

async function startHub(config: CameraConfig, outDir: string): Promise<LiveHub> {
  const existing = hubs.get(config.deviceId);
  if (existing) {
    if (outDir && !existing.outDir) existing.outDir = outDir;
    return existing;
  }
  const controller = new AbortController();
  const settings = readLiveSettings();
  const codec: RtspCodec | "hevc" = config.protocol === "rtsp" ? await probeRtsp(rtspUrl(config)) : "hevc";
  const videoFormat = codec === "h264" ? "h264" : "hevc";
  const lensCount = stackedLenses(config);
  const watchMotion = Boolean(outDir) && (settings.mode === "motion" || lensCount > 1);
  const bands = watchMotion ? bandDetectors(lensCount, settings) : [];
  const activeSession: LiveSession = {
    outDir: outDir || "",
    mode: settings.mode,
    cameraId: config.deviceId,
    videoFormat,
    lensCount,
    recorders: lensRecorders(outDir, settings.mode, videoFormat, config.deviceId, lensCount),
    bands,
    motion: bands[0] || null,
  };
  session = activeSession;
  const active: LiveHub = {
    deviceId: config.deviceId,
    config,
    outDir: outDir || "",
    controller,
    socket: null,
    viewChild: null,
    motionChild: null,
    activeSession,
    viewers: new Set(),
    lastJpeg: null,
    talk: null,
    ready: Promise.resolve(),
    running: Promise.resolve(),
    idleTimer: null,
  };
  hubs.set(config.deviceId, active);
  let markReady: () => void = () => undefined;
  let markFailed: (error: unknown) => void = () => undefined;
  active.ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    markFailed = reject;
  });
  active.running = (async () => {
    let stopped = false;
    const halt = () => {
      if (stopped) return;
      stopped = true;
      active.socket?.close();
      if (active.viewChild && active.viewChild.exitCode === null) active.viewChild.kill("SIGKILL");
      if (active.motionChild && active.motionChild.exitCode === null) active.motionChild.kill("SIGKILL");
      for (const viewer of active.viewers) {
        if (!viewer.res.writableEnded) viewer.res.end();
      }
      active.viewers.clear();
      closeLiveAudio(active.deviceId);
      stopTalk();
    };
    controller.signal.addEventListener("abort", halt);
    try {
      if (config.protocol === "rtsp") {
        await runRtsp(active, config, codec === "h264" ? "h264" : "hevc", markReady, markFailed);
        return;
      }
      const opened = await openLive(config);
      if (controller.signal.aborted || !currentHub(active)) {
        opened.socket.close();
        markFailed(new Error("Live picture stopped before it opened"));
        return;
      }
      active.socket = opened.socket;
      active.talk = { ticket: opened.ticket, version: opened.version, key: opened.key };
      active.socket.idle(15000);
      active.viewChild = spawnViewFfmpeg();
      let ffmpegError = "";
      active.viewChild.stderr?.on("data", (chunk: Buffer) => {
        ffmpegError = (ffmpegError + chunk.toString()).slice(-500);
      });
      active.viewChild.on("close", (code) => {
        if (code && code !== 255 && ffmpegError) console.error(ffmpegError.trim());
        if (currentHub(active)) stopLive(active.deviceId);
      });
      if (outDir) {
        active.motionChild = spawnMotionFfmpeg(activeSession.lensCount);
        active.motionChild.stderr?.on("data", () => undefined);
        active.motionChild.on("error", () => undefined);
        attachMotionReader(active.motionChild.stdout, active, activeSession);
        if (settings.mode === "motion") warmHumanDetect();
      }
      attachViewPublisher(active.viewChild, active);
      markReady();
      await writeFrames(
        active.socket,
        opened.key,
        active.viewChild,
        active.motionChild,
        controller.signal,
        activeSession,
      );
    } catch (error) {
      markFailed(error);
    } finally {
      const saving = activeSession.recorders;
      activeSession.recorders = [];
      activeSession.motion = null;
      if (session === activeSession) session = null;
      halt();
      for (const recorder of saving) await recorder.stop();
      if (currentHub(active)) hubs.delete(active.deviceId);
    }
  })();
  return active;
}

function attachViewer(active: LiveHub, res: ServerResponse, close: AbortSignal) {
  clearHubIdle(active);
  res.writeHead(200, {
    "content-type": "multipart/x-mixed-replace; boundary=frame",
    "cache-control": "no-store, no-cache",
    connection: "close",
  });
  res.flushHeaders();
  const viewer: LiveViewer = {
    res,
    signal: close,
    queue: [],
    pumping: false,
  };
  active.viewers.add(viewer);
  if (active.lastJpeg) {
    viewer.queue.push(active.lastJpeg);
    pumpViewer(viewer);
  }
  let dropped = false;
  const drop = () => {
    if (dropped) return;
    dropped = true;
    active.viewers.delete(viewer);
    if (!res.writableEnded) res.end();
    scheduleHubIdle(active);
  };
  close.addEventListener("abort", drop, { once: true });
  res.on("close", drop);
}

/* One camera pull shared by every browser. Extra tabs only copy MJPEG from this PC. */
export async function streamLive(
  config: CameraConfig,
  res: ServerResponse,
  close: AbortSignal,
  outDir?: string,
): Promise<void> {
  const active = await startHub(config, outDir || "");
  try {
    await active.ready;
  } catch {
    if (!res.headersSent) res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    if (!res.writableEnded) res.end("Live picture is not ready");
    return;
  }
  if (close.aborted || !currentHub(active) || active.controller.signal.aborted) {
    if (!res.headersSent) res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    if (!res.writableEnded) res.end("Live picture is not ready");
    return;
  }
  attachViewer(active, res, close);
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    close.addEventListener("abort", done, { once: true });
    res.on("close", done);
  });
}
