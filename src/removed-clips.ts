import fs from "node:fs";
import path from "node:path";
import { appRoot } from "./app-root.js";
import { clipClock, keepCutoff, readKeep } from "./keep.js";
import type { LibraryCamera } from "./library-camera.js";
import { listClips, resolveClip, resolveOutDir } from "./media.js";

interface RemovedClip {
  outDir: string;
  file: string;
  manual?: boolean;
}

function removedFile(): string {
  return path.join(appRoot(), "runtime", "removed.json");
}

function readRecords(): RemovedClip[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(removedFile(), "utf8")) as RemovedClip[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && item.outDir && /^\d{4}-\d{2}-\d{2}\/\d{6}\.mp4$/.test(item.file));
  } catch {
    return [];
  }
}

function writeRecords(records: RemovedClip[]) {
  const dest = removedFile();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temp = `${dest}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(records), { mode: 0o600 });
  fs.renameSync(temp, dest);
}

function sameDir(left: string, right: string): boolean {
  return resolveOutDir(left) === resolveOutDir(right);
}

/* Drop a record once the file is back, or once the keep limit includes that clip again.
   Manual deletes stay blocked so sync does not fetch them again. */
export function syncRemoved(outDir: string | undefined, now = new Date()): string[] {
  const dir = resolveOutDir(outDir);
  const records = readRecords();
  const keep = readKeep();
  const limited = Boolean(keep && sameDir(keep.outDir, dir));
  const cutoff = limited && keep ? keepCutoff(now, keep).getTime() : null;
  const next = records.filter((item) => {
    if (!sameDir(item.outDir, dir)) return true;
    const full = resolveClip(dir, item.file);
    if (full && fs.existsSync(full) && fs.statSync(full).size > 4096) return false;
    if (item.manual) return true;
    if (cutoff === null) return false;
    const when = clipClock(item.file);
    return Boolean(when && when.getTime() <= cutoff);
  });
  if (next.length !== records.length) writeRecords(next);
  return next.filter((item) => sameDir(item.outDir, dir)).map((item) => item.file);
}

export function rememberRemoved(outDir: string, files: string[], manual = false) {
  const dir = resolveOutDir(outDir);
  const records = readRecords();
  for (const file of files) {
    const normalized = file.replaceAll("\\", "/");
    if (!/^\d{4}-\d{2}-\d{2}\/\d{6}\.mp4$/.test(normalized)) continue;
    const existing = records.find((item) => sameDir(item.outDir, dir) && item.file === normalized);
    if (existing) {
      if (manual) existing.manual = true;
      continue;
    }
    records.push({ outDir: dir, file: normalized, ...(manual ? { manual: true } : {}) });
  }
  writeRecords(records);
}

export function listedClips(outDir: string | undefined, now = new Date(), day?: string, camera?: LibraryCamera) {
  syncRemoved(outDir, now);
  const dir = resolveOutDir(outDir);
  const clips = listClips(outDir, day, camera).map((clip) => ({ ...clip, removed: false }));
  /* Keep-limit auto-deletes stay visible as crossed-out rows so they can be
     fetched again after the keep window is raised. Manual trash deletes stay
     off the list (still blocked from re-download via removed.json). */
  for (const item of readRecords()) {
    if (!sameDir(item.outDir, dir) || item.manual) continue;
    if (day && !item.file.startsWith(`${day}/`)) continue;
    if (camera?.id && !camera.legacy) continue;
    if (clips.some((clip) => clip.file.replaceAll("\\", "/") === item.file)) continue;
    clips.push({
      file: item.file,
      bytes: 0,
      seconds: 0,
      screens: 0,
      origin: "download",
      trigger: null,
      humanDetected: false,
      humanScore: 0,
      audio: false,
      live: false,
      lens: 0,
      removed: true,
    });
  }
  return clips;
}
