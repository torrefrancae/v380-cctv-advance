import fs from "node:fs";
import path from "node:path";
import type { LiveTrigger } from "./live-record.js";

export interface CctvMotionPoint {
  t: number;
  p: number;
}

export interface CctvClipEntry {
  id: string;
  file: string;
  trigger: LiveTrigger;
  startedAt: string;
  endedAt: string;
  motionMinPercent: number;
  motionMinSeconds: number;
  qualifiedSeconds: number;
  graph: CctvMotionPoint[];
  humanDetected?: boolean;
  humanScore?: number;
}

export interface CctvDayFile {
  version: 1;
  day: string;
  clips: CctvClipEntry[];
}

export function cctvDayPath(dayFolder: string): string {
  return path.join(dayFolder, "cctv.json");
}

export function readCctvDay(dayFolder: string, day: string): CctvDayFile {
  const file = cctvDayPath(dayFolder);
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as CctvDayFile;
    if (saved?.version === 1 && Array.isArray(saved.clips)) {
      return {
        version: 1,
        day: saved.day || day,
        clips: saved.clips.filter((clip) => clip && typeof clip.file === "string" && typeof clip.id === "string"),
      };
    }
  } catch {
    /* Start a fresh day file when missing or broken. */
  }
  return { version: 1, day, clips: [] };
}

export function appendCctvClip(dayFolder: string, day: string, entry: CctvClipEntry) {
  fs.mkdirSync(dayFolder, { recursive: true });
  const current = readCctvDay(dayFolder, day);
  const next = current.clips.filter((clip) => clip.id !== entry.id && clip.file !== entry.file);
  next.push(entry);
  next.sort((a, b) => a.file.localeCompare(b.file));
  const body: CctvDayFile = { version: 1, day, clips: next };
  const target = cctvDayPath(dayFolder);
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`);
  fs.renameSync(temp, target);
}

export function removeCctvClip(dayFolder: string, day: string, file: string) {
  const target = cctvDayPath(dayFolder);
  if (!fs.existsSync(target)) return;
  const current = readCctvDay(dayFolder, day);
  const rel = file.includes("/") ? file : `${day}/${file}`;
  const name = path.basename(rel);
  const next = current.clips.filter((clip) => clip.file !== rel && path.basename(clip.file) !== name);
  if (next.length === current.clips.length) return;
  if (!next.length) {
    fs.rmSync(target, { force: true });
    return;
  }
  const body: CctvDayFile = { version: 1, day, clips: next };
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`);
  fs.renameSync(temp, target);
}

export function findCctvClip(dayFolder: string, day: string, file: string): CctvClipEntry | null {
  const rel = file.includes("/") ? file : `${day}/${file}`;
  const name = path.basename(rel);
  return readCctvDay(dayFolder, day).clips.find((clip) => clip.file === rel || path.basename(clip.file) === name) || null;
}
