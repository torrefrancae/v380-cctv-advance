import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { appRoot } from "./app-root.js";
import { faceSourceKey, replaceFacesForSource } from "./face-shots.js";
import { readSidecarCamera } from "./library-camera.js";
import { listHumanShots } from "./human-shots.js";
import { readLiveSettings } from "./live-settings.js";
import { resolveOutDir } from "./media.js";

/** Bump when detection changes so already-scanned stills get another pass. */
const SCAN_VERSION = 2;
/** One catch-up window after a detector change. Covers a missed day plus the next. */
const MIGRATION_LOOKBACK_HOURS = 72;

interface ScanState {
  /** source relative path → source mtime when scanned */
  scanned: Record<string, number>;
  version: number;
  lastRunAt: number;
  lastRunSaved: number;
  lastError?: string;
}

let timer: NodeJS.Timeout | null = null;
let running = false;
let bootTimer: NodeJS.Timeout | null = null;
let faceWorker: Worker | null = null;
let faceJob = 0;
const faceWait = new Map<number, {
  resolve: (crops: Array<{ jpeg: Buffer; score: number }>) => void;
  reject: (error: Error) => void;
}>();

function startFaceWorker(): Worker {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "face-worker.mjs");
  const child = new Worker(file);
  child.on("message", (message: { id: number; crops?: Array<{ jpeg: Uint8Array; score: number }>; error?: string }) => {
    const wait = faceWait.get(message.id);
    if (!wait) return;
    faceWait.delete(message.id);
    if (message.error) {
      wait.reject(new Error(message.error));
      return;
    }
    wait.resolve((message.crops || []).map((crop) => ({
      jpeg: Buffer.from(crop.jpeg),
      score: crop.score,
    })));
  });
  const fail = (error: Error) => {
    if (faceWorker === child) faceWorker = null;
    for (const wait of faceWait.values()) wait.reject(error);
    faceWait.clear();
  };
  child.on("error", fail);
  child.on("exit", (code) => {
    if (code) fail(new Error(`face worker exited ${code}`));
    else if (faceWorker === child) faceWorker = null;
  });
  child.unref();
  return child;
}

function detectFrame(file: string): Promise<Array<{ jpeg: Buffer; score: number }>> {
  const id = faceJob + 1;
  faceJob = id;
  if (!faceWorker) faceWorker = startFaceWorker();
  const child = faceWorker;
  return new Promise((resolve, reject) => {
    faceWait.set(id, { resolve, reject });
    child.postMessage({ id, file });
  });
}

function stateFile(): string {
  return path.join(appRoot(), "runtime", "face-scan.json");
}

function readState(): ScanState {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), "utf8")) as Partial<ScanState>;
    return {
      scanned: raw.scanned && typeof raw.scanned === "object" ? raw.scanned : {},
      version: Number(raw.version) || 1,
      lastRunAt: Number(raw.lastRunAt) || 0,
      lastRunSaved: Number(raw.lastRunSaved) || Number((raw as { lastSaved?: number }).lastSaved) || 0,
      lastError: typeof raw.lastError === "string" ? raw.lastError : undefined,
    };
  } catch {
    return { scanned: {}, version: SCAN_VERSION, lastRunAt: 0, lastRunSaved: 0 };
  }
}

function writeState(state: ScanState) {
  const dest = stateFile();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temp = `${dest}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state));
  fs.renameSync(temp, dest);
}

/** Prefer wall-clock from path (day + HHMMSS); fall back to file mtime. */
function frameStampMs(file: string, fallback: number): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})\/humans\/(\d{2})(\d{2})(\d{2})/.exec(file.replaceAll("\\", "/"));
  if (!match) return fallback;
  const stamp = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  ).getTime();
  return Number.isFinite(stamp) ? stamp : fallback;
}

function humanFramePaths(outDir: string | undefined, lookbackHours: number): Array<{ file: string; mtimeMs: number; full: string }> {
  const dir = resolveOutDir(outDir);
  const cutoff = Date.now() - Math.max(1, lookbackHours) * 3_600_000;
  const frames: Array<{ file: string; mtimeMs: number; full: string }> = [];
  for (const shot of listHumanShots(outDir)) {
    for (const file of shot.frames) {
      const full = path.join(dir, file);
      if (!fs.existsSync(full)) continue;
      const stat = fs.statSync(full);
      if (stat.size < 64) continue;
      const at = frameStampMs(file, stat.mtimeMs);
      if (at < cutoff) continue;
      frames.push({ file, mtimeMs: stat.mtimeMs, full });
    }
  }
  frames.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return frames;
}

export function faceScanStatus() {
  const settings = readLiveSettings();
  const state = readState();
  return {
    enabled: settings.faceScanEnabled,
    intervalMinutes: settings.faceScanIntervalMinutes,
    lookbackHours: settings.faceScanLookbackHours,
    version: state.version || 1,
    running,
    lastRunAt: state.lastRunAt || null,
    lastRunSaved: state.lastRunSaved,
    lastError: state.lastError || null,
    scannedCount: Object.keys(state.scanned).length,
  };
}

function alreadyHasFaces(outDir: string | undefined, file: string): boolean {
  const normalized = file.replaceAll("\\", "/");
  const day = normalized.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const groupDir = path.join(resolveOutDir(outDir), day, "faces", faceSourceKey(normalized));
  if (!fs.existsSync(groupDir)) return false;
  return fs.readdirSync(groupDir).some((name) => name.toLowerCase().endsWith(".jpg"));
}

/** Scan pending screenshot frames (incl. 10s sub-stills) in the lookback window. */
export async function runFaceScan(outDir?: string): Promise<{ scanned: number; saved: number; pending: number }> {
  if (running) return { scanned: 0, saved: 0, pending: 0 };
  const settings = readLiveSettings();
  if (!settings.faceScanEnabled) return { scanned: 0, saved: 0, pending: 0 };
  running = true;
  const state = readState();
  let scanned = 0;
  let saved = 0;
  try {
    const migration = state.version !== SCAN_VERSION;
    const lookback = migration
      ? Math.max(settings.faceScanLookbackHours, MIGRATION_LOOKBACK_HOURS)
      : settings.faceScanLookbackHours;
    const frames = humanFramePaths(outDir, lookback);
    const pending = frames.filter((frame) => {
      if (migration) return !alreadyHasFaces(outDir, frame.file);
      const prior = state.scanned[frame.file];
      return !(prior && Math.abs(prior - frame.mtimeMs) < 1);
    }).length;
    for (const frame of frames) {
      if (migration && alreadyHasFaces(outDir, frame.file)) continue;
      const prior = state.scanned[frame.file];
      if (!migration && prior && Math.abs(prior - frame.mtimeMs) < 1) continue;
      const crops = await detectFrame(frame.full);
      const written = replaceFacesForSource(
        outDir,
        frame.file,
        crops.map((crop) => ({ jpeg: crop.jpeg, score: crop.score })),
        readSidecarCamera(frame.full) || 0,
      );
      state.scanned[frame.file] = frame.mtimeMs;
      scanned += 1;
      saved += written.length;
      state.lastError = undefined;
      writeState(state);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    state.version = SCAN_VERSION;
    state.lastRunAt = Date.now();
    state.lastRunSaved = saved;
    writeState(state);
    return { scanned, saved, pending };
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error);
    state.lastRunAt = Date.now();
    state.lastRunSaved = saved;
    writeState(state);
    throw error;
  } finally {
    running = false;
  }
}

function scheduleNext() {
  if (timer) clearInterval(timer);
  timer = null;
  const settings = readLiveSettings();
  if (!settings.faceScanEnabled) return;
  const ms = Math.max(1, settings.faceScanIntervalMinutes) * 60_000;
  timer = setInterval(() => {
    void runFaceScan().catch(() => undefined);
  }, ms);
  timer.unref?.();
}

/** Start the periodic face scanner (and a short delayed first pass). */
export function startFaceScanScheduler() {
  scheduleNext();
  if (bootTimer) clearTimeout(bootTimer);
  const settings = readLiveSettings();
  if (!settings.faceScanEnabled) return;
  bootTimer = setTimeout(() => {
    void runFaceScan().catch(() => undefined);
  }, 20_000);
  bootTimer.unref?.();
}

export function refreshFaceScanScheduler() {
  startFaceScanScheduler();
}
