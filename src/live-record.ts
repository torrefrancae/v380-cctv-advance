import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ffmpegBin } from "./app-root.js";
import { LIVE_SEGMENT_SECONDS, readLiveSettings, type LiveRecordMode } from "./live-settings.js";

const COMMENT = "Streamed by V380 Capture";
const MOTION_HOLD_MS = 10_000;
const PREROLL_MAX_BYTES = 2_500_000;

export type ClipOrigin = "live" | "download";
export type LiveTrigger = "always" | "motion";

export interface LiveRecordStatus {
  recording: boolean;
  file: string;
  bytes: number;
  mode: LiveRecordMode;
  motion: boolean;
  motionPercent: number;
  motionQualified: boolean;
  motionQualifiedSeconds: number;
}

type SavedHandler = (file: string, trigger: LiveTrigger) => void;

let active: LiveRecorder | null = null;
let onSaved: SavedHandler | null = null;

export function setLiveSavedHandler(handler: SavedHandler | null) {
  onSaved = handler;
}

export function liveRecordStatus(outDir?: string): LiveRecordStatus {
  if (!active) {
    return {
      recording: false,
      file: "",
      bytes: 0,
      mode: "off",
      motion: false,
      motionPercent: 0,
      motionQualified: false,
      motionQualifiedSeconds: 0,
    };
  }
  return active.status(outDir);
}

export function originFile(clip: string): string {
  return clip.replace(/\.mp4$/i, ".origin.json");
}

export function readOrigin(clip: string): ClipOrigin {
  return readOriginMeta(clip).origin;
}

export function readLiveTrigger(clip: string): LiveTrigger | null {
  return readOriginMeta(clip).trigger;
}

export function readOriginMeta(clip: string): { origin: ClipOrigin; trigger: LiveTrigger | null } {
  try {
    const saved = JSON.parse(fs.readFileSync(originFile(clip), "utf8")) as { origin?: string; trigger?: string };
    if (saved.origin !== "live") return { origin: "download", trigger: null };
    const trigger = saved.trigger === "motion" ? "motion" : "always";
    return { origin: "live", trigger };
  } catch {
    return { origin: "download", trigger: null };
  }
}

export function writeOrigin(clip: string, origin: ClipOrigin, extra?: Record<string, unknown>) {
  fs.writeFileSync(originFile(clip), JSON.stringify({ origin, comment: COMMENT, ...extra }));
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function nextLivePath(outDir: string, at = new Date()): string {
  for (let step = 0; step < 120; step += 1) {
    const clock = new Date(at.getTime() + step * 1000);
    const day = `${clock.getFullYear()}-${pad(clock.getMonth() + 1)}-${pad(clock.getDate())}`;
    const time = `${pad(clock.getHours())}${pad(clock.getMinutes())}${pad(clock.getSeconds())}`;
    const folder = path.join(outDir, day);
    const full = path.join(folder, `${time}.mp4`);
    if (!fs.existsSync(full) && !fs.existsSync(`${full}.partial.mp4`)) {
      fs.mkdirSync(folder, { recursive: true });
      return full;
    }
  }
  throw new Error("No free live clip name");
}

export class LiveRecorder {
  private child: ChildProcess | null = null;
  private partial = "";
  private finalPath = "";
  private started = 0;
  private closed = false;
  private rotating: Promise<void> = Promise.resolve();
  private mode: LiveRecordMode = "always";
  private trigger: "always" | "motion" = "always";
  private armedUntil = 0;
  private motionNow = false;
  private motionPercent = 0;
  private qualifiedMs = 0;
  private lastQualifyAt = 0;
  private minPercent = 2;
  private minSeconds = 4;
  private preroll: Buffer[] = [];
  private prerollBytes = 0;

  constructor(private readonly outDir: string, mode: LiveRecordMode = "always") {
    this.applyMotionRules();
    this.setMode(mode);
    active = this;
  }

  applyMotionRules() {
    const settings = readLiveSettings();
    this.minPercent = settings.motionMinPercent;
    this.minSeconds = settings.motionMinSeconds;
  }

  setMode(mode: LiveRecordMode) {
    const next = mode === "motion" ? "motion" : mode === "off" ? "off" : "always";
    this.mode = next;
    this.trigger = next === "motion" ? "motion" : "always";
    this.applyMotionRules();
    if (next === "motion") {
      if (this.child) this.armedUntil = Date.now() + MOTION_HOLD_MS;
    } else {
      this.armedUntil = 0;
      this.motionNow = false;
      this.motionPercent = 0;
      this.qualifiedMs = 0;
      this.lastQualifyAt = 0;
      this.preroll = [];
      this.prerollBytes = 0;
    }
  }

  noteMotion(percent = 0) {
    if (this.closed || this.mode !== "motion") return;
    const amount = Math.max(0, Math.min(100, Number(percent) || 0));
    this.motionPercent = amount;
    if (amount <= this.minPercent) return;
    const now = Date.now();
    if (this.lastQualifyAt > 0) {
      const gap = now - this.lastQualifyAt;
      if (gap > 0 && gap <= 1000) this.qualifiedMs += gap;
    }
    this.lastQualifyAt = now;
    this.motionNow = true;
    const wasRecording = Boolean(this.child);
    this.armedUntil = now + MOTION_HOLD_MS;
    if (!wasRecording) this.openSegment(true);
  }

  status(root?: string): LiveRecordStatus {
    const full = this.partial || this.finalPath;
    const holding = this.mode === "motion" && Date.now() < this.armedUntil;
    const qualifiedSeconds = Math.round(this.qualifiedMs / 100) / 10;
    const motionQualified = this.mode === "motion" && this.qualifiedMs >= this.minSeconds * 1000;
    if (!full && !this.child && !holding) {
      return {
        recording: false,
        file: "",
        bytes: 0,
        mode: this.mode,
        motion: false,
        motionPercent: this.motionPercent,
        motionQualified: false,
        motionQualifiedSeconds: qualifiedSeconds,
      };
    }
    let bytes = 0;
    try {
      if (this.partial && fs.existsSync(this.partial)) bytes = fs.statSync(this.partial).size;
      else if (this.finalPath && fs.existsSync(this.finalPath)) bytes = fs.statSync(this.finalPath).size;
    } catch {
      bytes = 0;
    }
    const base = root || this.outDir;
    const rel = path.relative(base, this.finalPath || (full ? full.replace(/\.partial\.mp4$/i, "") : "")).split(path.sep).join("/");
    return {
      recording: !this.closed && Boolean(this.child),
      file: rel ? rel.replace(/\.partial\.mp4$/i, ".mp4") : "",
      bytes,
      mode: this.mode,
      motion: this.motionNow || holding,
      motionPercent: this.motionPercent,
      motionQualified,
      motionQualifiedSeconds: qualifiedSeconds,
    };
  }

  write(chunk: Buffer) {
    if (this.closed || !chunk.length || this.mode === "off") return;

    if (this.mode === "motion") {
      this.pushPreroll(chunk);
      const now = Date.now();
      if (now >= this.armedUntil) {
        this.motionNow = false;
        this.lastQualifyAt = 0;
        if (this.child) {
          this.rotating = this.rotating.then(() => this.closeSegment());
        }
        return;
      }
    }

    if (this.child && Date.now() - this.started >= LIVE_SEGMENT_SECONDS * 1000) {
      this.rotating = this.rotating.then(async () => {
        await this.closeSegment();
        if (!this.closed && (this.mode === "always" || Date.now() < this.armedUntil)) {
          this.openSegment(false);
        }
      });
    }

    if (!this.child || this.child.stdin?.destroyed) {
      if (this.mode === "motion" && Date.now() >= this.armedUntil) return;
      if (this.closed) return;
      this.openSegment(false);
    }
    const activeStdin = this.child?.stdin;
    if (!activeStdin || activeStdin.destroyed) return;
    activeStdin.write(chunk);
  }

  async stop() {
    this.closed = true;
    this.armedUntil = 0;
    this.motionNow = false;
    await this.rotating;
    await this.closeSegment();
    if (active === this) active = null;
  }

  private pushPreroll(chunk: Buffer) {
    this.preroll.push(chunk);
    this.prerollBytes += chunk.length;
    while (this.prerollBytes > PREROLL_MAX_BYTES && this.preroll.length > 1) {
      const dropped = this.preroll.shift();
      if (dropped) this.prerollBytes -= dropped.length;
    }
  }

  private openSegment(flushPreroll: boolean) {
    if (this.child) return;
    this.finalPath = nextLivePath(this.outDir);
    this.partial = `${this.finalPath}.partial.mp4`;
    this.started = Date.now();
    this.child = spawn(ffmpegBin(), [
      "-hide_banner", "-loglevel", "error",
      "-fflags", "+genpts",
      "-f", "hevc", "-i", "pipe:0",
      "-an",
      "-c:v", "copy",
      "-metadata", `comment=${COMMENT}`,
      "-metadata", `description=${COMMENT}`,
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
      "-f", "mp4",
      this.partial,
    ], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    this.child.stderr?.on("data", () => undefined);
    this.child.on("error", () => undefined);
    if (flushPreroll && this.preroll.length) {
      const stdin = this.child.stdin;
      for (const piece of this.preroll) stdin?.write(piece);
      this.preroll = [];
      this.prerollBytes = 0;
    }
  }

  private closeSegment(): Promise<void> {
    const child = this.child;
    const partial = this.partial;
    const finalPath = this.finalPath;
    const trigger = this.trigger;
    const qualifiedMs = this.qualifiedMs;
    const minMs = this.minSeconds * 1000;
    this.child = null;
    this.partial = "";
    this.qualifiedMs = 0;
    this.lastQualifyAt = 0;
    if (!child) {
      this.finalPath = "";
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try {
          const keep = trigger !== "motion" || qualifiedMs >= minMs;
          if (keep && fs.existsSync(partial) && fs.statSync(partial).size > 4096) {
            fs.renameSync(partial, finalPath);
            writeOrigin(finalPath, "live", {
              trigger,
              motionQualifiedSeconds: Math.round(qualifiedMs / 100) / 10,
              motionMinSeconds: this.minSeconds,
              motionMinPercent: this.minPercent,
            });
            const rel = path.relative(this.outDir, finalPath).split(path.sep).join("/");
            onSaved?.(rel, trigger);
          } else {
            fs.rmSync(partial, { force: true });
            fs.rmSync(finalPath, { force: true });
            fs.rmSync(finalPath.replace(/\.mp4$/i, ".origin.json"), { force: true });
          }
        } catch {
          fs.rmSync(partial, { force: true });
        }
        this.finalPath = "";
        resolve();
      };
      child.once("close", finish);
      try {
        child.stdin?.end();
      } catch {
        child.kill("SIGKILL");
        finish();
        return;
      }
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 4000);
    });
  }
}
