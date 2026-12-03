#!/usr/bin/env npx tsx
/**
 * One-shot: sample frames from saved day clips and write Humans stills.
 * Live detect keeps owning real-time screenshots going forward.
 *
 * Usage:
 *   npx tsx scripts/backfill-human-shots.ts --day 2026-12-04 --outDir /path/to/recordings
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ffmpegBin } from "../src/app-root.js";
import { detectHumanInJpegStrict, warmHumanDetect } from "../src/human-detect.js";
import { saveHumanShot } from "../src/human-shots.js";
import { readLiveSettings } from "../src/live-settings.js";
import { resolveOutDir } from "../src/media.js";

/** One still per recording — first hit wins. */
const MAX_SHOTS_PER_CLIP = 1;

/** Coarser steps on long clips so CPU TF does not starve the live UI for hours. */
function sampleStep(duration: number): number {
  if (duration > 120) return 5;
  if (duration > 30) return 2;
  return 1;
}

function argValue(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  if (at < 0) return undefined;
  return process.argv[at + 1];
}

function clipStart(day: string, name: string): Date | null {
  const match = /^(\d{2})(\d{2})(\d{2})\.mp4$/i.exec(name);
  if (!match || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return new Date(
    Number(day.slice(0, 4)),
    Number(day.slice(5, 7)) - 1,
    Number(day.slice(8, 10)),
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  );
}

function probeSeconds(file: string): number {
  const result = spawnSync(ffmpegBin(), [
    "-hide_banner", "-i", file,
  ], { encoding: "utf8", windowsHide: true });
  const text = `${result.stderr || ""}\n${result.stdout || ""}`;
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (!match) return 0;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function grabJpeg(file: string, atSeconds: number): Buffer | null {
  const result = spawnSync(ffmpegBin(), [
    "-hide_banner", "-loglevel", "error",
    "-ss", atSeconds.toFixed(3),
    "-i", file,
    "-frames:v", "1",
    "-an",
    "-vf", "scale=640:-2",
    "-q:v", "5",
    "-f", "image2pipe",
    "-vcodec", "mjpeg",
    "pipe:1",
  ], { encoding: "buffer", windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0 || !result.stdout?.length) return null;
  return Buffer.from(result.stdout);
}

function alreadyHasShot(outDir: string, day: string, name: string, duration: number): boolean {
  const start = clipStart(day, name);
  if (!start) return false;
  const folder = path.join(outDir, day, "humans");
  if (!fs.existsSync(folder)) return false;
  const from = start.getTime();
  const to = from + Math.max(1, duration) * 1000;
  for (const entry of fs.readdirSync(folder)) {
    const match = /^(\d{2})(\d{2})(\d{2})(?:-\d+)?\.jpg$/i.exec(entry);
    if (!match) continue;
    const at = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate(),
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
    ).getTime();
    if (at >= from && at <= to) return true;
  }
  return false;
}

async function processClip(
  outDir: string,
  day: string,
  name: string,
  minScore: number,
): Promise<{ file: string; shots: string[]; checked: number; skipped?: boolean }> {
  const full = path.join(outDir, day, name);
  const start = clipStart(day, name) || new Date();
  const duration = Math.max(1, Math.floor(probeSeconds(full)));
  if (alreadyHasShot(outDir, day, name, duration)) {
    return { file: `${day}/${name}`, shots: [], checked: 0, skipped: true };
  }
  const shots: string[] = [];
  let checked = 0;
  const step = sampleStep(duration);
  for (let t = 0; t < duration && shots.length < MAX_SHOTS_PER_CLIP; t += step) {
    const jpeg = grabJpeg(full, t);
    checked += 1;
    if (!jpeg) continue;
    const result = await detectHumanInJpegStrict(jpeg, minScore);
    /* Let the live Node server breathe between CPU-heavy TF frames. */
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (!result.found) continue;
    const at = new Date(start.getTime() + t * 1000);
    const saved = saveHumanShot(outDir, jpeg, result.score, at);
    if (saved) shots.push(`${saved.file} @${t}s score=${result.score}`);
  }
  return { file: `${day}/${name}`, shots, checked };
}

async function main() {
  try {
    if (typeof process.setPriority === "function") process.setPriority(15);
  } catch {
    /* best-effort niceness only */
  }
  const day = (argValue("--day") || new Date().toISOString().slice(0, 10)).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Use --day YYYY-MM-DD");
  const outDir = resolveOutDir(argValue("--outDir") || process.env.V380_OUT_DIR || "");
  const folder = path.join(outDir, day);
  if (!fs.existsSync(folder)) throw new Error(`Missing day folder ${folder}`);
  const clips = fs.readdirSync(folder).filter((name) => /^\d{6}\.mp4$/i.test(name)).sort();
  if (!clips.length) throw new Error(`No clips in ${folder}`);
  const minScore = Number(argValue("--score")) || readLiveSettings().humanDetectMinScore;
  console.log(`backfill day=${day} clips=${clips.length} outDir=${outDir} score>=${minScore}`);
  warmHumanDetect();
  let saved = 0;
  let skipped = 0;
  for (const name of clips) {
    const result = await processClip(outDir, day, name, minScore);
    if (result.skipped) {
      skipped += 1;
      console.log(`${result.file} skip=already-has-shot`);
      continue;
    }
    saved += result.shots.length;
    console.log(`${result.file} frames=${result.checked} shots=${result.shots.length}`);
    for (const line of result.shots) console.log(`  ${line}`);
  }
  console.log(`done saved=${saved} skipped=${skipped}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
