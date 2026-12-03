import fs from "node:fs";
import path from "node:path";
import { appRoot } from "./app-root.js";

export const LIVE_SEGMENT_SECONDS = 300;
export type LiveRecordMode = "off" | "always" | "motion";

export interface LiveSettings {
  mode: LiveRecordMode;
  motionSensitivity: number;
}

function settingsFile(): string {
  return path.join(appRoot(), "runtime", "live.json");
}

function clampSensitivity(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 100;
  return Math.max(0, Math.min(100, n));
}

function normalizeMode(value: unknown, fallbackRecord?: boolean): LiveRecordMode {
  if (value === "off" || value === "always" || value === "motion") return value;
  if (fallbackRecord === false) return "off";
  return "motion";
}

export function readLiveSettings(): LiveSettings {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as Partial<LiveSettings> & { record?: boolean };
    return {
      mode: normalizeMode(saved.mode, saved.record),
      motionSensitivity: clampSensitivity(saved.motionSensitivity ?? 100),
    };
  } catch {
    return { mode: "motion", motionSensitivity: 100 };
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
      : clampSensitivity(patch.motionSensitivity),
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
