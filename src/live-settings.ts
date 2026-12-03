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
}

function settingsFile(): string {
  return path.join(appRoot(), "runtime", "live.json");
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
  };
}

export function readLiveSettings(): LiveSettings {
  const defaults = defaultLiveSettings();
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as Partial<LiveSettings> & { record?: boolean };
    return {
      mode: normalizeMode(saved.mode, saved.record),
      motionSensitivity: clamp(saved.motionSensitivity ?? defaults.motionSensitivity, defaults.motionSensitivity, 0, 100),
      motionMinPercent: clamp(saved.motionMinPercent ?? defaults.motionMinPercent, defaults.motionMinPercent, 0.1, 100),
      motionMinSeconds: clamp(saved.motionMinSeconds ?? defaults.motionMinSeconds, defaults.motionMinSeconds, 1, 300),
    };
  } catch {
    return defaults;
  }
}

export function isLiveRecordEnabled(): boolean {
  return readLiveSettings().mode !== "off";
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
