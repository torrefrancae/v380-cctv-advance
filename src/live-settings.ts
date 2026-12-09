import fs from "node:fs";
import path from "node:path";
import { appRoot } from "./app-root.js";

export const LIVE_SEGMENT_SECONDS = 300;
export type LiveRecordMode = "off" | "always" | "motion";

export interface LiveSettings {
  mode: LiveRecordMode;
  motionSensitivity: number;
  motionMinPercent: number;
  motionMinSeconds: number;
  motionHoldSeconds: number;
  motionHoldPercent: number;
  humanDetectEnabled: boolean;
  humanDetectMinScore: number;
  /** Seconds between person scans while a motion burst is open. */
  humanDetectIntervalSeconds: number;
  humanSoundEnabled: boolean;
  /** Periodically crop faces from Screenshots stills. */
  faceScanEnabled: boolean;
  /** Minutes between face-collection scans. Default 10. */
  faceScanIntervalMinutes: number;
  /** Only scan Screenshots (including 10s sub-stills) newer than this many hours. Default 3. */
  faceScanLookbackHours: number;
  /** Live microphone level, 0–100. Independent of clip playback. */
  liveVolume: number;
  /** Saved-clip playback level, 0–100. Independent of the live microphone. */
  clipVolume: number;
}

function settingsFile(): string {
  return path.join(appRoot(), "runtime", "live.json");
}

function volume(value: unknown, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(0, n));
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n * 10) / 10));
}

function normalizeMode(value: unknown, fallbackRecord?: boolean): LiveRecordMode {
  if (value === "off" || value === "always" || value === "motion") return value;
  if (fallbackRecord === false) return "off";
  return "motion";
}

export function defaultLiveSettings(): LiveSettings {
  return {
    mode: "motion",
    /* 100 was too hot; 2 is a 98% cut and pairs with the 2% pixel floor. */
    motionSensitivity: 2,
    motionMinPercent: 2,
    motionMinSeconds: 4,
    motionHoldSeconds: 10,
    motionHoldPercent: 0.5,
    humanDetectEnabled: true,
    humanDetectMinScore: 0.45,
    humanDetectIntervalSeconds: 10,
    humanSoundEnabled: true,
    faceScanEnabled: true,
    faceScanIntervalMinutes: 10,
    faceScanLookbackHours: 3,
    liveVolume: 100,
    clipVolume: 100,
  };
}

export function readLiveSettings(): LiveSettings {
  const defaults = defaultLiveSettings();
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as Partial<LiveSettings> & { record?: boolean; soundEnabled?: boolean };
    return {
      mode: normalizeMode(saved.mode, saved.record),
      motionSensitivity: clamp(saved.motionSensitivity ?? defaults.motionSensitivity, defaults.motionSensitivity, 0, 100),
      motionMinPercent: clamp(saved.motionMinPercent ?? defaults.motionMinPercent, defaults.motionMinPercent, 0.1, 100),
      motionMinSeconds: clamp(saved.motionMinSeconds ?? defaults.motionMinSeconds, defaults.motionMinSeconds, 1, 300),
      motionHoldSeconds: clamp(saved.motionHoldSeconds ?? defaults.motionHoldSeconds, defaults.motionHoldSeconds, 1, 120),
      motionHoldPercent: clamp(saved.motionHoldPercent ?? defaults.motionHoldPercent, defaults.motionHoldPercent, 0.1, 100),
      humanDetectEnabled: typeof saved.humanDetectEnabled === "boolean"
        ? saved.humanDetectEnabled
        : defaults.humanDetectEnabled,
      humanDetectMinScore: clamp(
        saved.humanDetectMinScore ?? defaults.humanDetectMinScore,
        defaults.humanDetectMinScore,
        0.1,
        0.95,
      ),
      humanDetectIntervalSeconds: clamp(
        saved.humanDetectIntervalSeconds ?? defaults.humanDetectIntervalSeconds,
        defaults.humanDetectIntervalSeconds,
        3,
        120,
      ),
      humanSoundEnabled: typeof saved.humanSoundEnabled === "boolean"
        ? saved.humanSoundEnabled
        : defaults.humanSoundEnabled,
      faceScanEnabled: typeof saved.faceScanEnabled === "boolean"
        ? saved.faceScanEnabled
        : defaults.faceScanEnabled,
      faceScanIntervalMinutes: clamp(
        saved.faceScanIntervalMinutes ?? defaults.faceScanIntervalMinutes,
        defaults.faceScanIntervalMinutes,
        1,
        180,
      ),
      faceScanLookbackHours: clamp(
        saved.faceScanLookbackHours ?? defaults.faceScanLookbackHours,
        defaults.faceScanLookbackHours,
        1,
        168,
      ),
      liveVolume: saved.liveVolume === undefined
        ? (saved.soundEnabled === false ? 0 : defaults.liveVolume)
        : volume(saved.liveVolume, defaults.liveVolume),
      clipVolume: saved.clipVolume === undefined
        ? defaults.clipVolume
        : volume(saved.clipVolume, defaults.clipVolume),
    };
  } catch {
    return defaults;
  }
}

export function isLiveRecordEnabled(): boolean {
  return readLiveSettings().mode !== "off";
}

/** How long a person badge stays up without a new sighting. Two scan gaps, at least 8s. */
export function personBadgeMs(intervalSeconds?: number): number {
  const seconds = intervalSeconds ?? readLiveSettings().humanDetectIntervalSeconds;
  return Math.max(8, seconds) * 2 * 1000;
}

export function writeLiveSettings(patch: Partial<LiveSettings> & { enabled?: boolean; record?: boolean }): LiveSettings {
  const current = readLiveSettings();
  let mode = current.mode;
  if (patch.mode) mode = normalizeMode(patch.mode);
  else if (typeof patch.enabled === "boolean") mode = patch.enabled ? (current.mode === "off" ? "motion" : current.mode) : "off";
  else if (typeof patch.record === "boolean") mode = patch.record ? (current.mode === "off" ? "motion" : current.mode) : "off";
  const next: LiveSettings = {
    mode,
    motionSensitivity: patch.motionSensitivity === undefined
      ? current.motionSensitivity
      : clamp(patch.motionSensitivity, current.motionSensitivity, 0, 100),
    motionMinPercent: patch.motionMinPercent === undefined
      ? current.motionMinPercent
      : clamp(patch.motionMinPercent, current.motionMinPercent, 0.1, 100),
    motionMinSeconds: patch.motionMinSeconds === undefined
      ? current.motionMinSeconds
      : clamp(patch.motionMinSeconds, current.motionMinSeconds, 1, 300),
    motionHoldSeconds: patch.motionHoldSeconds === undefined
      ? current.motionHoldSeconds
      : clamp(patch.motionHoldSeconds, current.motionHoldSeconds, 1, 120),
    motionHoldPercent: patch.motionHoldPercent === undefined
      ? current.motionHoldPercent
      : clamp(patch.motionHoldPercent, current.motionHoldPercent, 0.1, 100),
    humanDetectEnabled: typeof patch.humanDetectEnabled === "boolean"
      ? patch.humanDetectEnabled
      : current.humanDetectEnabled,
    humanDetectMinScore: patch.humanDetectMinScore === undefined
      ? current.humanDetectMinScore
      : clamp(patch.humanDetectMinScore, current.humanDetectMinScore, 0.1, 0.95),
    humanDetectIntervalSeconds: patch.humanDetectIntervalSeconds === undefined
      ? current.humanDetectIntervalSeconds
      : clamp(patch.humanDetectIntervalSeconds, current.humanDetectIntervalSeconds, 3, 120),
    humanSoundEnabled: typeof patch.humanSoundEnabled === "boolean"
      ? patch.humanSoundEnabled
      : current.humanSoundEnabled,
    faceScanEnabled: typeof patch.faceScanEnabled === "boolean"
      ? patch.faceScanEnabled
      : current.faceScanEnabled,
    faceScanIntervalMinutes: patch.faceScanIntervalMinutes === undefined
      ? current.faceScanIntervalMinutes
      : clamp(patch.faceScanIntervalMinutes, current.faceScanIntervalMinutes, 1, 180),
    faceScanLookbackHours: patch.faceScanLookbackHours === undefined
      ? current.faceScanLookbackHours
      : clamp(patch.faceScanLookbackHours, current.faceScanLookbackHours, 1, 168),
    liveVolume: patch.liveVolume === undefined ? current.liveVolume : volume(patch.liveVolume, current.liveVolume),
    clipVolume: patch.clipVolume === undefined ? current.clipVolume : volume(patch.clipVolume, current.clipVolume),
  };
  const dest = settingsFile();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temp = `${dest}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(temp, dest);
  return next;
}

export function writeLiveRecordEnabled(record: boolean): LiveSettings {
  return writeLiveSettings({ enabled: record });
}
