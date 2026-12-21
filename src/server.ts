import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { spawn } from "node:child_process";
import { appRoot } from "./app-root.js";
import { ensureFfmpeg, ffmpegStatus } from "./ffmpeg-setup.js";
import { recentDays, runSync, type SyncEvent } from "./job.js";
import { discoverOnvif } from "./onvif.js";
import { probeRtsp, rtspUrl } from "./rtsp.js";
import { discover, login, type CameraConfig } from "./session.js";
import { cancelPreview, clipInfo, dayFolder, pipeDownload, pipeFile, previewFile, previewStatus, resolveClip, resolveDownload, resolveOutDir } from "./media.js";
import { readCctvDay } from "./cctv-day.js";
import { clearDuty, msUntilThreeAm, readDuty, writeDuty } from "./duty.js";
import { SD_SYNC_ENABLED } from "./features.js";
import { ensureDefaultKeep, parseKeep, pruneKept, readKeep, removeLocalClip, writeKeep } from "./keep.js";
import type { LibraryCamera } from "./library-camera.js";
import { listClipDays, listFaceDays, listHumanDays } from "./library-days.js";
import { listedClips, rememberRemoved, syncRemoved } from "./removed-clips.js";
import { lastHumanDetect, warmHumanDetect } from "./human-detect.js";
import { listHumanShots, pipeHumanShot, removeHumanShot, resolveHumanShot } from "./human-shots.js";
import { listFaceCollections, pipeFaceShot, removeFaceShot, resolveFaceShot } from "./face-shots.js";
import { faceScanStatus, refreshFaceScanScheduler, runFaceScan, startFaceScanScheduler } from "./face-scan.js";
import { warmFaceDetect } from "./face-detect.js";
import { streamLiveAudio } from "./live-audio.js";
import { applyLiveRecordPreference, liveHumanDetect, liveLensMotion, liveMotionPercent, liveTalkAuth, stopLive, streamLive } from "./live.js";
import { pushTalkPcm, stopTalk } from "./talk.js";
import { liveMotionClips, liveRecordStatus, setLiveSavedHandler } from "./live-record.js";
import { isLiveRecordEnabled, LIVE_SEGMENT_SECONDS, readLiveSettings, writeLiveSettings } from "./live-settings.js";
import { unmuteMachineSpeakers } from "./speakers.js";
import { ensureThumb } from "./thumb.js";
import { streamPlay } from "./play.js";
import { forgetCamera, rememberCamera, savedCamera, savedCameras, savedIds } from "./saved-cameras.js";
import { deviceFromV380, readV380Devices } from "./v380-store.js";

const root = appRoot();

const appFiles: Record<string, { file: string; type: string }> = {
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json; charset=utf-8" },
  "/icon-192.png": { file: "icon-192.png", type: "image/png" },
  "/icon-512.png": { file: "icon-512.png", type: "image/png" },
};

interface StartBody {
  host?: string;
  port?: number;
  deviceId?: number;
  username?: string;
  password?: string;
  name?: string;
  days?: number;
  date?: string;
  outDir?: string;
  limit?: number;
  fromApp?: boolean;
  keepAmount?: number | string;
  keepUnit?: string;
  protocol?: string;
  rtspPath?: string;
  lenses?: number;
}

const listeners = new Set<http.ServerResponse>();
let active: AbortController | null = null;
let activeFile = "";
let activeBytes = 0;
let activePercent = 0;
let restarting = false;
let paused = false;
let resumeSoon = false;

function send(res: http.ServerResponse, status: number, body: unknown) {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(json);
}

function emit(event: SyncEvent | { type: "error"; message: string } | { type: "idle" } | { type: "paused" } | { type: "live-saved"; file: string; trigger?: "always" | "motion" } | { type: "live-sound"; volume: number } | { type: "clip-sound"; volume: number } | { type: "log"; message: string }) {
  if (event.type === "focus") {
    activeFile = event.file;
    activeBytes = 0;
    activePercent = 0;
  }
  if (event.type === "progress") {
    activeFile = event.file;
    activeBytes = event.bytes;
    activePercent = event.percent;
  }
  if (event.type === "done" || event.type === "error" || event.type === "idle") {
    activeFile = "";
    activeBytes = 0;
    activePercent = 0;
  }
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const listener of listeners) {
    if (listener.destroyed || listener.writableEnded) {
      listeners.delete(listener);
      continue;
    }
    try {
      listener.write(line);
    } catch {
      listeners.delete(listener);
    }
  }
  if (event.type === "log" && event.message.startsWith("saved ")) {
    const found = event.message.match(/(\d{4}-\d{2}-\d{2}[/\\]\d{6}\.mp4)/);
    if (found) releaseOne(found[1].replaceAll("\\", "/"));
  }
}

async function readJson(req: http.IncomingMessage): Promise<StartBody> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 100_000) throw new Error("request is too large");
    chunks.push(buf);
  }
  if (size === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as StartBody;
}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new Error("request is too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function defaultHumanSoundPath(): string {
  return path.join(root, "public", "sounds", "human-chime.mp3");
}

function customHumanSoundPath(): string {
  return path.join(root, "runtime", "human-chime.mp3");
}

function resolveHumanSoundPath(): { file: string; custom: boolean } {
  const custom = customHumanSoundPath();
  if (fs.existsSync(custom) && fs.statSync(custom).isFile()) return { file: custom, custom: true };
  return { file: defaultHumanSoundPath(), custom: false };
}

async function cameraFrom(body: StartBody): Promise<CameraConfig> {
  const deviceId = Number(body.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error("Enter the camera device id");
  const kept = savedCamera(deviceId);
  const protocol = body.protocol === "rtsp" || kept?.protocol === "rtsp" ? "rtsp" : "v380";
  let host = (body.host ?? "").trim();
  let username = (body.username ?? "").trim();
  let password = body.password ?? "";
  let port = Number(body.port || 0);
  let rtspPath = (body.rtspPath ?? "").trim();
  if (kept) {
    host = host || kept.host;
    username = username || kept.username;
    password = password || kept.password;
    if (!port) port = kept.port;
    rtspPath = rtspPath || kept.rtspPath;
  }
  if (protocol === "rtsp") {
    if (!host) throw new Error("Enter the camera IP address");
    if (!port) port = 554;
    if (!rtspPath.startsWith("/")) rtspPath = `/${rtspPath || "live/ch00_0"}`;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Enter a valid port");
    return { host, port, deviceId, username, password, protocol: "rtsp", rtspPath, lenses: 1 };
  }
  if (!username || !password || !host) {
    const saved = await deviceFromV380(deviceId);
    if (saved) {
      host = host || saved.host;
      username = username || saved.username;
      password = password || saved.password;
      if (!port) port = saved.port;
    }
  }
  if (!port) port = 8800;
  if (!host) throw new Error("Enter the camera IP address");
  if (!username || !password) throw new Error("Enter the username and device password");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Enter a valid port");
  return { host, port, deviceId, username, password, protocol: "v380" };
}

async function startSync(body: StartBody) {
  if (!SD_SYNC_ENABLED) throw new Error("SD card syncing is turned off");
  if (active) throw new Error("A download is already running");
  const config = await cameraFrom(body);
  if (config.protocol === "rtsp") throw new Error("This camera has no SD card to download");
  rememberCamera({
    id: config.deviceId,
    name: body.name?.trim() || savedCamera(config.deviceId)?.name || `Camera ${config.deviceId}`,
    host: config.host,
    port: config.port,
    username: config.username,
    password: config.password,
    protocol: "v380",
    rtspPath: "",
    lenses: 0,
  });
  await ensureFfmpeg();
  const date = (body.date ?? "").trim();
  const days = date ? [date] : recentDays(Math.max(1, Math.min(60, Number(body.days || 7))));
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Use a date like 2026-11-17");
  const outDir = path.resolve(body.outDir?.trim() || path.join(root, "recordings"));
  const limit = body.limit ? Number(body.limit) : Number.POSITIVE_INFINITY;
  const dayCount = Math.max(1, Math.min(60, Number(body.days || 7)));
  paused = false;
  writeDuty({
    name: body.name?.trim() || savedCamera(config.deviceId)?.name || `Camera ${config.deviceId}`,
    host: config.host,
    port: config.port,
    deviceId: config.deviceId,
    username: config.username,
    password: config.password,
    days: date ? 1 : dayCount,
    date,
    outDir,
    paused: false,
  });
  rememberKeep(body, outDir);
  const controller = new AbortController();
  active = controller;
  emit({ type: "log", message: "Starting download. Closing the page leaves this running." });
  void runSync({ config, days, outDir, limit, signal: controller.signal }, emit)
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      emit({ type: "error", message });
    })
    .finally(() => {
      active = null;
      emit({ type: "idle" });
      if (restarting) return;
      if (resumeSoon) {
        resumeSoon = false;
        void resumeDuty();
        return;
      }
      if (paused || readDuty()?.paused) return;
      if (readDuty()) setTimeout(() => { void resumeDuty(); }, 5000);
    });
}

function rememberKeep(body: StartBody, outDir: string) {
  if (body.keepAmount === undefined && body.keepUnit === undefined) return;
  writeKeep(parseKeep(body.keepAmount, body.keepUnit, outDir));
  sweepOldVideos();
}

function sweepOldVideos(): string[] {
  const keep = readKeep();
  syncRemoved(keep ? keep.outDir : path.join(root, "recordings"));
  return [];
}

/* One saved video may remove one older video. Nothing is deleted when nothing new was saved. */
function releaseOne(savedFile: string): string[] {
  const keep = readKeep();
  if (!keep) return [];
  const deleted = pruneKept(keep, new Date(), savedFile, 1);
  if (!deleted.length) return [];
  rememberRemoved(keep.outDir, deleted);
  emit({ type: "log", message: `Removed 1 local video older than ${keep.amount} ${keep.unit}.` });
  return deleted;
}

function holdDuty(on: boolean) {
  paused = on;
  const duty = readDuty();
  if (!duty) return;
  writeDuty({ ...duty, paused: on });
}

function resumeDuty() {
  if (!SD_SYNC_ENABLED) return;
  const duty = readDuty();
  if (!duty || duty.paused || paused || active) return;
  void startSync({
    name: duty.name,
    host: duty.host,
    port: duty.port,
    deviceId: duty.deviceId,
    username: duty.username,
    password: duty.password,
    days: duty.days,
    date: duty.date,
    outDir: duty.outDir,
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
  });
}

function requestIsSecure(req: http.IncomingMessage) {
  return req.socket instanceof tls.TLSSocket && req.socket.encrypted;
}

function httpsPageRedirect(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  if (requestIsSecure(req) || (req.method !== "GET" && req.method !== "HEAD")) return false;
  if (url.searchParams.get("full") === "1") return false;
  if (url.pathname !== "/" && url.pathname !== "/watch" && url.pathname !== "/mobile" && url.pathname !== "/mobile/") return false;
  const hostname = (req.headers.host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (!hostname || hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return false;
  res.writeHead(302, {
    location: `https://${hostname}${url.pathname}${url.search}`,
    "cache-control": "no-store",
  });
  res.end();
  return true;
}

function ignoreClientClose(req: http.IncomingMessage, res: http.ServerResponse) {
  const ignore = () => undefined;
  req.on("error", ignore);
  res.on("error", ignore);
  const socket = req.socket;
  if (!socket || socket.listenerCount("error") > 0) return;
  socket.on("error", ignore);
}

function libraryCamera(url: URL): LibraryCamera | undefined {
  const id = Number(url.searchParams.get("camera"));
  if (!Number.isInteger(id) || id <= 0) return undefined;
  const camera = savedCamera(id);
  const v380 = savedCameras().filter((item) => item.protocol !== "rtsp").map((item) => item.id).sort((a, b) => a - b);
  return { id, legacy: Boolean(camera && camera.protocol !== "rtsp" && v380[0] === id) };
}

function queryDay(url: URL): string | undefined {
  const day = (url.searchParams.get("day") || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
}

const handleRequest: http.RequestListener = async (req, res) => {
  ignoreClientClose(req, res);
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  try {
    if (httpsPageRedirect(req, res, url)) return;
    if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/watch")) {
      const file = url.pathname === "/watch" ? "watch.html" : "index.html";
      const body = fs.readFileSync(path.join(root, "public", file));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-length": body.length });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/mobile" || url.pathname === "/mobile/")) {
      const body = fs.readFileSync(path.join(root, "public", "mobile", "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-length": body.length });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    const appFile = appFiles[url.pathname];
    if (req.method === "GET" && appFile) {
      res.writeHead(200, { "content-type": appFile.type, "cache-control": "no-store" });
      res.end(fs.readFileSync(path.join(root, "public", appFile.file)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/reveal") {
      const body = await readJson(req);
      const folder = dayFolder(body.outDir, (body.date ?? "").trim());
      fs.mkdirSync(folder, { recursive: true });
      const opener = process.platform === "win32"
        ? spawn("explorer.exe", [folder])
        : spawn(process.platform === "darwin" ? "open" : "xdg-open", [folder]);
      opener.on("error", () => undefined);
      opener.unref();
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/keep") {
      const keep = readKeep();
      send(res, 200, { amount: keep?.amount ?? null, unit: keep?.unit ?? "days", outDir: keep?.outDir ?? "" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/keep") {
      const body = await readJson(req);
      const outDir = body.outDir?.trim() || readKeep()?.outDir || path.join(root, "recordings");
      writeKeep(parseKeep(body.keepAmount, body.keepUnit, outDir));
      const deleted = sweepOldVideos();
      const keep = readKeep();
      send(res, 200, { ok: true, deleted, amount: keep?.amount ?? null, unit: keep?.unit ?? null });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/days") {
      const outDir = url.searchParams.get("outDir") ?? undefined;
      const kind = url.searchParams.get("kind") || "videos";
      const camera = libraryCamera(url);
      const days = kind === "shots"
        ? listHumanDays(outDir, camera)
        : kind === "faces"
          ? listFaceDays(outDir, camera)
          : listClipDays(outDir, camera);
      send(res, 200, { days });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/clips") {
      const outDir = url.searchParams.get("outDir") ?? undefined;
      send(res, 200, { clips: listedClips(outDir, new Date(), queryDay(url), libraryCamera(url)) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/humans") {
      const outDir = url.searchParams.get("outDir") ?? undefined;
      send(res, 200, { shots: listHumanShots(outDir, queryDay(url), libraryCamera(url)) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/faces") {
      const outDir = url.searchParams.get("outDir") ?? undefined;
      send(res, 200, {
        collections: listFaceCollections(outDir, queryDay(url), libraryCamera(url)),
        scan: faceScanStatus(),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/faces/scan") {
      const result = await runFaceScan(url.searchParams.get("outDir") ?? undefined);
      send(res, 200, { ok: true, ...result, scan: faceScanStatus() });
      return;
    }
    if (req.method === "GET" && (url.pathname === "/api/face" || url.pathname === "/api/face/download")) {
      const shot = resolveFaceShot(url.searchParams.get("outDir") ?? undefined, url.searchParams.get("file") ?? "");
      if (!shot || !fs.existsSync(shot) || fs.statSync(shot).size < 64) {
        send(res, 404, { error: "Face shot not found" });
        return;
      }
      pipeFaceShot(req, res, shot, url.pathname.endsWith("/download"));
      return;
    }
    if ((req.method === "DELETE" || req.method === "POST") && (url.pathname === "/api/face" || url.pathname === "/api/face/delete")) {
      const outDir = url.searchParams.get("outDir") ?? undefined;
      const file = (url.searchParams.get("file") ?? "").replaceAll("\\", "/");
      if (!removeFaceShot(outDir, file)) {
        send(res, 404, { error: "Face shot not found" });
        return;
      }
      send(res, 200, { ok: true, file });
      return;
    }
    if (req.method === "GET" && (url.pathname === "/api/human" || url.pathname === "/api/human/download")) {
      const shot = resolveHumanShot(url.searchParams.get("outDir") ?? undefined, url.searchParams.get("file") ?? "");
      if (!shot || !fs.existsSync(shot) || fs.statSync(shot).size < 64) {
        send(res, 404, { error: "Human shot not found" });
        return;
      }
      pipeHumanShot(req, res, shot, url.pathname.endsWith("/download"));
      return;
    }
    if ((req.method === "DELETE" || req.method === "POST") && (url.pathname === "/api/human" || url.pathname === "/api/human/delete")) {
      const outDir = url.searchParams.get("outDir") ?? undefined;
      const file = (url.searchParams.get("file") ?? "").replaceAll("\\", "/");
      if (!removeHumanShot(outDir, file)) {
        send(res, 404, { error: "Human shot not found" });
        return;
      }
      send(res, 200, { ok: true, file });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/cctv") {
      const day = (url.searchParams.get("day") || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Use a day like 2026-12-03");
      const outDir = resolveOutDir(url.searchParams.get("outDir") ?? undefined);
      const book = readCctvDay(path.join(outDir, day), day);
      for (const live of liveMotionClips()) {
        if (!live.file.startsWith(day + "/")) continue;
        const entry = {
          id: live.file,
          file: live.file,
          trigger: "motion" as const,
          startedAt: new Date(live.startedAt || Date.now()).toISOString(),
          endedAt: new Date().toISOString(),
          motionMinPercent: live.minPercent,
          motionMinSeconds: readLiveSettings().motionMinSeconds,
          qualifiedSeconds: live.qualifiedSeconds,
          graph: live.graph,
        };
        const index = book.clips.findIndex((clip) => clip.file === live.file);
        if (index >= 0) book.clips[index] = entry;
        else book.clips.push(entry);
      }
      send(res, 200, book);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/play") {
      await ensureFfmpeg();
      const start = Number(url.searchParams.get("start"));
      streamPlay(req, res, url.searchParams.get("outDir") ?? undefined, url.searchParams.get("file") ?? "", Number.isFinite(start) ? start : 0);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/clip") {
      send(res, 200, await clipInfo(url.searchParams.get("outDir") ?? undefined, url.searchParams.get("file") ?? ""));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/preview/cancel") {
      cancelPreview();
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/preview") {
      await ensureFfmpeg();
      send(res, 200, await previewStatus(url.searchParams.get("outDir") ?? undefined, url.searchParams.get("file") ?? ""));
      return;
    }
    if (req.method === "GET" && url.pathname === "/media") {
      const clip = resolveClip(url.searchParams.get("outDir") ?? undefined, url.searchParams.get("file") ?? "");
      if (!clip || !fs.existsSync(clip)) {
        send(res, 404, { error: "Clip not found" });
        return;
      }
      pipeFile(req, res, clip);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/download") {
      const clip = resolveDownload(url.searchParams.get("outDir") ?? undefined, url.searchParams.get("file") ?? "");
      if (!clip || !fs.existsSync(clip) || fs.statSync(clip).size <= 4096) {
        send(res, 404, { error: "Clip not found" });
        return;
      }
      pipeDownload(res, clip);
      return;
    }
    if ((req.method === "DELETE" || req.method === "POST") && (url.pathname === "/api/clip" || url.pathname === "/api/clip/delete")) {
      const outDir = url.searchParams.get("outDir") ?? undefined;
      const file = (url.searchParams.get("file") ?? "").replaceAll("\\", "/");
      try {
        if (!removeLocalClip(outDir, file, activeFile)) {
          send(res, 404, { error: "Clip not found" });
          return;
        }
      } catch (error) {
        send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      rememberRemoved(resolveOutDir(outDir), [file], true);
      cancelPreview();
      send(res, 200, { ok: true, file });
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/preview/")) {
      const id = url.pathname.slice("/preview/".length).replace(/\.mp4$/, "");
      const clip = previewFile(id);
      if (!clip) {
        send(res, 404, { error: "Clip not found" });
        return;
      }
      pipeFile(req, res, clip);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/thumb") {
      await ensureFfmpeg();
      const thumb = await ensureThumb(url.searchParams.get("outDir") ?? undefined, url.searchParams.get("file") ?? "");
      if (!thumb) {
        send(res, 404, { error: "No preview yet" });
        return;
      }
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": fs.statSync(thumb).size,
        "cache-control": "private, max-age=86400",
      });
      fs.createReadStream(thumb).pipe(res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      const live = liveRecordStatus(resolveOutDir(undefined));
      send(res, 200, {
        ...ffmpegStatus(),
        running: active !== null,
        paused: paused || Boolean(readDuty()?.paused),
        activeFile,
        activeBytes,
        activePercent,
        liveRecording: live.recording,
        liveFile: live.file,
        liveBytes: live.bytes,
        liveRecordEnabled: isLiveRecordEnabled(),
        liveRecordMode: readLiveSettings().mode,
        liveMotion: live.motion,
        liveLenses: liveLensMotion(),
        liveMotionPercent: Math.max(live.motionPercent || 0, liveMotionPercent()),
        liveMotionQualified: live.motionQualified,
        liveMotionQualifiedSeconds: live.motionQualifiedSeconds,
        liveMotionSensitivity: readLiveSettings().motionSensitivity,
        liveMotionMinPercent: readLiveSettings().motionMinPercent,
        liveMotionMinSeconds: readLiveSettings().motionMinSeconds,
        liveMotionHoldSeconds: readLiveSettings().motionHoldSeconds,
        liveMotionHoldPercent: readLiveSettings().motionHoldPercent,
        liveHumanDetectEnabled: readLiveSettings().humanDetectEnabled,
        liveHumanDetectMinScore: readLiveSettings().humanDetectMinScore,
        liveHumanDetectIntervalSeconds: readLiveSettings().humanDetectIntervalSeconds,
        liveHumanSoundEnabled: readLiveSettings().humanSoundEnabled,
        liveFaceScanEnabled: readLiveSettings().faceScanEnabled,
        liveFaceScanIntervalMinutes: readLiveSettings().faceScanIntervalMinutes,
        liveFaceScanLookbackHours: readLiveSettings().faceScanLookbackHours,
        liveVolume: readLiveSettings().liveVolume,
        clipVolume: readLiveSettings().clipVolume,
        liveFaceScan: faceScanStatus(),
        liveHumanDetected: live.humanDetected || liveHumanDetect().found,
        liveHumanScore: Math.max(live.humanScore || 0, liveHumanDetect().score || 0),
        liveHumanReady: liveHumanDetect().ready || lastHumanDetect().ready,
        liveSegmentSeconds: LIVE_SEGMENT_SECONDS,
        sdSyncEnabled: SD_SYNC_ENABLED,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/saved") {
      send(res, 200, { cameras: savedCameras() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/saved") {
      const body = await readJson(req);
      const config = await cameraFrom(body);
      const camera = rememberCamera({
        id: config.deviceId,
        name: body.name?.trim() || savedCamera(config.deviceId)?.name || `Camera ${config.deviceId}`,
        host: config.host,
        port: config.port,
        username: config.username,
        password: config.password,
        protocol: config.protocol === "rtsp" ? "rtsp" : "v380",
        rtspPath: config.rtspPath || "",
        lenses: config.protocol === "rtsp" ? 1 : 0,
      });
      send(res, 200, { ok: true, id: camera.id, name: camera.name });
      return;
    }
    if (req.method === "DELETE" && url.pathname === "/api/saved") {
      forgetCamera(Number(url.searchParams.get("id")));
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/discover") {
      const known = savedIds();
      const [v380, onvif] = await Promise.all([
        discover(2000).catch(() => []),
        discoverOnvif(2000).catch(() => []),
      ]);
      const onvifHosts = new Set(onvif.map((camera) => camera.host));
      const cameras = [
        ...v380.filter((camera) => !known.has(camera.id) && camera.port > 0 && !onvifHosts.has(camera.ip)).map((camera) => ({
          id: camera.id,
          name: `Camera ${camera.id}`,
          host: camera.ip,
          ip: camera.ip,
          port: camera.port,
          protocol: "v380" as const,
          lenses: 0,
        })),
        ...onvif.filter((camera) => !known.has(camera.id)),
      ];
      send(res, 200, { cameras });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/v380") {
      const saved = await readV380Devices();
      const live = await discover(2000);
      send(res, 200, {
        cameras: saved.filter((device) => !savedIds().has(device.id)).map((device) => {
          const match = live.find((camera) => camera.id === device.id);
          return {
            id: device.id,
            name: device.name,
            host: match?.ip || device.host,
            port: match?.port || device.port,
            username: device.username,
            hasLogin: Boolean(device.username && device.password),
            onNetwork: Boolean(match),
          };
        }),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/login") {
      const config = await cameraFrom(await readJson(req));
      if (config.protocol === "rtsp") {
        await probeRtsp(rtspUrl(config));
        send(res, 200, { ok: true, protocol: "rtsp" });
        return;
      }
      const session = await login(config);
      send(res, 200, { ok: true, version: session.version });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/sync") {
      if (!SD_SYNC_ENABLED) throw new Error("SD card syncing is turned off");
      await startSync(await readJson(req));
      send(res, 202, { ok: true, cameras: savedCameras() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/pause") {
      if (!SD_SYNC_ENABLED) throw new Error("SD card syncing is turned off");
      if (!active && !readDuty()) throw new Error("Nothing is downloading");
      holdDuty(true);
      emit({ type: "paused" });
      active?.abort();
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/resume") {
      if (!SD_SYNC_ENABLED) throw new Error("SD card syncing is turned off");
      const duty = readDuty();
      if (!duty) throw new Error("Nothing is paused");
      holdDuty(false);
      if (active) resumeSoon = true;
      else resumeDuty();
      send(res, 202, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/live/stop") {
      /* Browsers abort their own /api/live copy. Keep the shared camera pull for other viewers. */
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/live/record") {
      const settings = readLiveSettings();
      send(res, 200, {
        ok: true,
        enabled: settings.mode !== "off",
        mode: settings.mode,
        motionSensitivity: settings.motionSensitivity,
        motionMinPercent: settings.motionMinPercent,
        motionMinSeconds: settings.motionMinSeconds,
        motionHoldSeconds: settings.motionHoldSeconds,
        motionHoldPercent: settings.motionHoldPercent,
        humanDetectEnabled: settings.humanDetectEnabled,
        humanDetectMinScore: settings.humanDetectMinScore,
        humanDetectIntervalSeconds: settings.humanDetectIntervalSeconds,
        humanSoundEnabled: settings.humanSoundEnabled,
        faceScanEnabled: settings.faceScanEnabled,
        faceScanIntervalMinutes: settings.faceScanIntervalMinutes,
        faceScanLookbackHours: settings.faceScanLookbackHours,
        humanSoundCustom: resolveHumanSoundPath().custom,
        segmentSeconds: LIVE_SEGMENT_SECONDS,
        faceScan: faceScanStatus(),
        liveVolume: settings.liveVolume,
        clipVolume: settings.clipVolume,
      });
      return;
    }
    if (req.method === "GET" && (url.pathname === "/sounds/human-chime.mp3" || url.pathname === "/api/live/human-sound")) {
      const sound = resolveHumanSoundPath();
      if (!fs.existsSync(sound.file)) throw new Error("Human chime file is missing");
      const data = fs.readFileSync(sound.file);
      res.writeHead(200, {
        "content-type": "audio/mpeg",
        "content-length": data.length,
        "cache-control": "no-store",
        "x-v380-human-sound": sound.custom ? "custom" : "default",
      });
      res.end(data);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/live/human-sound") {
      const body = await readBody(req, 2_000_000);
      if (body.length < 64) throw new Error("Send an MP3 file");
      const dest = customHumanSoundPath();
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const temp = `${dest}.tmp`;
      fs.writeFileSync(temp, body, { mode: 0o600 });
      fs.renameSync(temp, dest);
      send(res, 200, { ok: true, custom: true, bytes: body.length });
      return;
    }
    if (req.method === "DELETE" && url.pathname === "/api/live/human-sound") {
      fs.rmSync(customHumanSoundPath(), { force: true });
      send(res, 200, { ok: true, custom: false });
      return;
    }
    if (req.method === "POST" && (url.pathname === "/api/live/sound" || url.pathname === "/api/clip/sound")) {
      const body = await readJson(req) as { volume?: unknown };
      const level = Math.round(Number(body.volume));
      if (!Number.isFinite(level) || level < 0 || level > 100) throw new Error("Send volume from 0 to 100");
      const clip = url.pathname === "/api/clip/sound";
      const saved = writeLiveSettings(clip ? { clipVolume: level } : { liveVolume: level });
      const volume = clip ? saved.clipVolume : saved.liveVolume;
      emit(clip ? { type: "clip-sound", volume } : { type: "live-sound", volume });
      send(res, 200, { ok: true, volume });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/live/record") {
      const body = await readJson(req) as {
        enabled?: boolean;
        mode?: "off" | "always" | "motion";
        motionSensitivity?: number;
        motionMinPercent?: number;
        motionMinSeconds?: number;
        motionHoldSeconds?: number;
        motionHoldPercent?: number;
        humanDetectEnabled?: boolean;
        humanDetectMinScore?: number;
        humanDetectIntervalSeconds?: number;
        humanSoundEnabled?: boolean;
        faceScanEnabled?: boolean;
        faceScanIntervalMinutes?: number;
        faceScanLookbackHours?: number;
      };
      if (
        body.mode === undefined
        && typeof body.enabled !== "boolean"
        && body.motionSensitivity === undefined
        && body.motionMinPercent === undefined
        && body.motionMinSeconds === undefined
        && body.motionHoldSeconds === undefined
        && body.motionHoldPercent === undefined
        && body.humanDetectEnabled === undefined
        && body.humanDetectMinScore === undefined
        && body.humanDetectIntervalSeconds === undefined
        && body.humanSoundEnabled === undefined
        && body.faceScanEnabled === undefined
        && body.faceScanIntervalMinutes === undefined
        && body.faceScanLookbackHours === undefined
      ) {
        throw new Error("Send mode, enabled, or a motion threshold");
      }
      const saved = writeLiveSettings(body);
      await applyLiveRecordPreference();
      if (saved.humanDetectEnabled && saved.mode === "motion") warmHumanDetect();
      if (saved.faceScanEnabled) {
        warmFaceDetect();
        refreshFaceScanScheduler();
      } else {
        refreshFaceScanScheduler();
      }
      const live = liveRecordStatus(resolveOutDir(undefined));
      send(res, 200, {
        ok: true,
        enabled: saved.mode !== "off",
        mode: saved.mode,
        motionSensitivity: saved.motionSensitivity,
        motionMinPercent: saved.motionMinPercent,
        motionMinSeconds: saved.motionMinSeconds,
        motionHoldSeconds: saved.motionHoldSeconds,
        motionHoldPercent: saved.motionHoldPercent,
        humanDetectEnabled: saved.humanDetectEnabled,
        humanDetectMinScore: saved.humanDetectMinScore,
        humanDetectIntervalSeconds: saved.humanDetectIntervalSeconds,
        humanSoundEnabled: saved.humanSoundEnabled,
        faceScanEnabled: saved.faceScanEnabled,
        faceScanIntervalMinutes: saved.faceScanIntervalMinutes,
        faceScanLookbackHours: saved.faceScanLookbackHours,
        humanSoundCustom: resolveHumanSoundPath().custom,
        segmentSeconds: LIVE_SEGMENT_SECONDS,
        faceScan: faceScanStatus(),
        liveRecording: live.recording,
        liveFile: live.file,
        liveBytes: live.bytes,
        liveMotion: live.motion,
        liveHumanDetected: live.humanDetected,
        liveHumanScore: live.humanScore,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/live") {
      const camera = savedCamera(Number(url.searchParams.get("id")));
      if (!camera) throw new Error("Save this camera first, including its username and password");
      await ensureFfmpeg();
      const closed = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) closed.abort();
      });
      const outDir = resolveOutDir(url.searchParams.get("outDir") ?? undefined);
      await streamLive({
        host: camera.host,
        port: camera.port || (camera.protocol === "rtsp" ? 554 : 8800),
        deviceId: camera.id,
        username: camera.username,
        password: camera.password,
        protocol: camera.protocol,
        rtspPath: camera.rtspPath,
        lenses: camera.lenses,
      }, res, closed.signal, outDir);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/live/audio") {
      const closed = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) closed.abort();
      });
      await streamLiveAudio(res, closed.signal, Number(url.searchParams.get("id")) || 0);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/live/talk") {
      const auth = liveTalkAuth();
      if (!auth) {
        send(res, 409, { error: "Open the live picture first" });
        return;
      }
      const pcm = await readBody(req, 64_000);
      await pushTalkPcm(auth, pcm);
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/live/talk/stop") {
      stopTalk();
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write("data: {\"type\":\"hello\"}\n\n");
      listeners.add(res);
      const drop = () => listeners.delete(res);
      req.on("close", drop);
      res.on("close", drop);
      return;
    }
    send(res, 404, { error: "Not found" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) send(res, 400, { error: message });
  }
};

const server = http.createServer(handleRequest);

function startHttps() {
  const certFile = process.env.V380_TLS_CERT || path.join(root, "runtime", "tls", "server.crt");
  const keyFile = process.env.V380_TLS_KEY || path.join(root, "runtime", "tls", "server.key");
  if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) return;
  const tlsPort = Number(process.env.V380_TLS_PORT || 443);
  const secureServer = https.createServer({
    cert: fs.readFileSync(certFile),
    key: fs.readFileSync(keyFile),
  }, handleRequest);
  secureServer.on("error", (error: NodeJS.ErrnoException) => {
    console.error(error.code === "EACCES" || error.code === "EADDRINUSE"
      ? `HTTPS cannot bind port ${tlsPort}`
      : error.message);
  });
  secureServer.listen(tlsPort, "0.0.0.0", () => {
    console.log(`HTTPS is on port ${tlsPort}`);
  });
  startPort80Redirect();
}

function redirectHost(header: string) {
  if (header.startsWith("[")) {
    const end = header.indexOf("]");
    return end > 0 ? header.slice(0, end + 1) : header;
  }
  return header.replace(/:\d+$/, "");
}

function startPort80Redirect() {
  const httpPort = Number(process.env.V380_HTTP_PORT || 80);
  const redirect = http.createServer((req, res) => {
    ignoreClientClose(req, res);
    const host = redirectHost(req.headers.host || "") || "localhost";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.writeHead(301, {
      location: `https://${host}${url.pathname}${url.search}`,
      "cache-control": "no-store",
    });
    res.end();
  });
  redirect.on("error", (error: NodeJS.ErrnoException) => {
    console.error(error.code === "EACCES" || error.code === "EADDRINUSE"
      ? `HTTP cannot bind port ${httpPort}`
      : error.message);
  });
  redirect.listen(httpPort, "0.0.0.0", () => {
    console.log(`HTTP port ${httpPort} redirects to HTTPS`);
  });
}

function stopForExit() {
  stopLive();
  setTimeout(() => process.exit(0), 5000);
}
process.on("SIGTERM", stopForExit);
process.on("SIGINT", stopForExit);

const port = Number(process.env.PORT || 8787);
server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") process.exit(86);
  console.error(error.message);
  process.exit(1);
});
startHttps();
server.listen(port, "0.0.0.0", () => {
  const name = os.hostname().trim() || "localhost";
  const address = `http://${name}:${port}`;
  console.log(`V380 CCTV Advance is at ${address}`);
  ensureDefaultKeep(path.join(root, "recordings"));
  sweepOldVideos();
  prunePreviews();
  setLiveSavedHandler((file, trigger) => {
    emit({ type: "live-saved", file, trigger });
    emit({ type: "log", message: `${trigger === "motion" ? "motion" : "streamed"} ${file}` });
  });
  void ensureFfmpeg().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
  });
  if (!SD_SYNC_ENABLED) {
    clearDuty();
    paused = false;
  } else {
    paused = Boolean(readDuty()?.paused);
    resumeDuty();
  }
  const sweep = setInterval(() => sweepOldVideos(), 15_000);
  sweep.unref();
  startFaceScanScheduler();
  if (readLiveSettings().faceScanEnabled) warmFaceDetect();
  unmuteMachineSpeakers();
  const restart = setTimeout(() => {
    restarting = true;
    active?.abort();
    setTimeout(() => process.exit(0), 800);
  }, msUntilThreeAm(new Date()));
  restart.unref();
  if (process.env.V380_NO_OPEN) return;
  const opener = process.platform === "win32"
    ? spawn("cmd.exe", ["/d", "/s", "/c", `start "" "${address}"`], { detached: true, stdio: "ignore", windowsHide: true })
    : spawn(process.platform === "darwin" ? "open" : "xdg-open", [address], { detached: true, stdio: "ignore" });
  opener.on("error", () => undefined);
  opener.unref();
});

function pruneOld(dir: string, days: number) {
  if (!fs.existsSync(dir)) return;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true });
    } catch {
      /* A preview can be open while it is pruned. */
    }
  }
}

function prunePreviews() {
  pruneOld(path.join(root, "runtime", "previews"), 3);
  pruneOld(path.join(root, "runtime", "thumbs"), 14);
}
