import fs from "node:fs";
import path from "node:path";
import { resolveOutDir } from "./media.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function dayDirs(outDir: string | undefined): string[] {
  const dir = resolveOutDir(outDir);
  if (!fs.existsSync(dir)) return [];
  const days: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!DAY.test(name)) continue;
    const folder = path.join(dir, name);
    if (!fs.statSync(folder).isDirectory()) continue;
    days.push(name);
  }
  days.sort().reverse();
  return days;
}

export function listClipDays(outDir: string | undefined): string[] {
  const dir = resolveOutDir(outDir);
  return dayDirs(outDir).filter((day) => {
    const names = fs.readdirSync(path.join(dir, day));
    return names.some((name) => /^\d{6}\.mp4$/.test(name));
  });
}

export function listHumanDays(outDir: string | undefined): string[] {
  const dir = resolveOutDir(outDir);
  return dayDirs(outDir).filter((day) => {
    const folder = path.join(dir, day, "humans");
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return false;
    return fs.readdirSync(folder).some((name) => /^\d{6}/.test(name));
  });
}

export function listFaceDays(outDir: string | undefined): string[] {
  const dir = resolveOutDir(outDir);
  return dayDirs(outDir).filter((day) => {
    const folder = path.join(dir, day, "faces");
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return false;
    return fs.readdirSync(folder).some((name) => fs.statSync(path.join(folder, name)).isDirectory());
  });
}
