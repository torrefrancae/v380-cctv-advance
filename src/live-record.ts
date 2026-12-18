import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";
import { ffmpegBin } from "./app-root.js";
import { appendCctvClip, type CctvMotionPoint } from "./cctv-day.js";
import { LIVE_SEGMENT_SECONDS, personBadgeMs, readLiveSettings, type LiveRecordMode } from "./live-settings.js";

const GRAPH_MIN_GAP_MS = 200;
const GRAPH_MAX_POINTS = 3600;

const COMMENT = "Streamed by V380 CCTV Advance";
const PREROLL_MAX_BYTES = 2_500_000;
const AUDIO_RATE = 8000;
const AUDIO_PREROLL_MAX_BYTES = AUDIO_RATE * 2 * 180;

interface TimedChunk {
  at: number;
  data: Buffer;
}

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
  humanDetected: boolean;
  humanScore: number;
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
      humanDetected: false,
      humanScore: 0,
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

export function readOriginMeta(clip: string): {
  origin: ClipOrigin;
  trigger: LiveTrigger | null;
  humanDetected: boolean;
  humanScore: number;
  cameraId?: number;
} {
  try {
    const saved = JSON.parse(fs.readFileSync(originFile(clip), "utf8")) as {
      origin?: string;
      trigger?: string;
      humanDetected?: boolean;
      humanScore?: number;
      cameraId?: number;
    };
    const cameraId = Number(saved.cameraId);
    const tagged = Number.isInteger(cameraId) && cameraId > 0 ? cameraId : undefined;
    if (saved.origin !== "live") {
      return { origin: "download", trigger: null, humanDetected: false, humanScore: 0, cameraId: tagged };
    }
    const trigger = saved.trigger === "motion" ? "motion" : "always";
    const humanScore = Math.max(0, Math.min(1, Number(saved.humanScore) || 0));
    return {
      origin: "live",
      trigger,
      humanDetected: Boolean(saved.humanDetected),
      humanScore,
      cameraId: tagged,
    };
  } catch {
    return { origin: "download", trigger: null, humanDetected: false, humanScore: 0 };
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
  private segmentDue = false;
  private quietDue = false;
  private mode: LiveRecordMode = "always";
  private trigger: "always" | "motion" = "always";
  private armedUntil = 0;
  private motionNow = false;
  private motionPercent = 0;
  private qualifiedMs = 0;
  private lastQualifyAt = 0;
  private minPercent = 2;
  private minSeconds = 4;
  private holdMs = 10_000;
  private holdPercent = 0.5;
  private preroll: TimedChunk[] = [];
  private prerollBytes = 0;
  private audioPreroll: TimedChunk[] = [];
  private audioPrerollBytes = 0;
  private clipId = "";
  private graph: CctvMotionPoint[] = [];
  private lastGraphAt = 0;
  private humanHit = false;
  private humanScore = 0;
  private humanSeenAt = 0;
  private quietTimer: ReturnType<typeof setInterval> | null = null;
  private humanKeep = false;
  /** Relative group folder for stills in this burst, e.g. 2026-12-04/humans/002200 */
  private humanGroupRel: string | null = null;
  private lastHumanScanAt = 0;

  constructor(
    private readonly outDir: string,
    mode: LiveRecordMode = "always",
    private readonly videoFormat: "hevc" | "h264" = "hevc",
    private readonly cameraId = 0,
  ) {
    this.applyMotionRules();
    this.setMode(mode);
    this.quietTimer = setInterval(() => this.releaseQuietSegment(), 1000);
    this.quietTimer.unref();
    active = this;
  }

  /** Person badge only. A kept clip can outlive the sighting. */
  private personVisible(): boolean {
    return this.humanHit && this.humanSeenAt > 0 && Date.now() - this.humanSeenAt <= personBadgeMs();
  }

  clearHumanVisible(): void {
    this.humanHit = false;
    this.humanScore = 0;
    this.humanSeenAt = 0;
  }

  applyMotionRules() {
    const settings = readLiveSettings();
    this.minPercent = settings.motionMinPercent;
    this.minSeconds = settings.motionMinSeconds;
    this.holdMs = Math.round(settings.motionHoldSeconds * 1000);
    this.holdPercent = settings.motionHoldPercent;
  }

  /** True after a person hit on the current burst — clip is kept. */
  humanConfirmed(): boolean {
    return this.humanKeep;
  }

  humanGroup(): string | null {
    return this.humanGroupRel;
  }

  setHumanGroup(group: string | null) {
    this.humanGroupRel = group;
  }

  /** Rate-limit person scans for this burst (interval seconds). */
  takeHumanScanSlot(intervalSeconds: number): boolean {
    const gap = Math.max(1, Number(intervalSeconds) || 10) * 1000;
    const now = Date.now();
    if (this.lastHumanScanAt > 0 && now - this.lastHumanScanAt < gap) return false;
    this.lastHumanScanAt = now;
    return true;
  }

  /** Person found on a motion frame — keep the clip and qualify immediately. */
  confirmHuman(score = 0) {
    if (this.closed || this.mode !== "motion") return;
    const amount = Math.max(0, Math.min(1, Number(score) || 0));
    this.humanHit = true;
    this.humanSeenAt = Date.now();
    if (this.humanKeep) {
      this.humanScore = Math.max(this.humanScore, Math.round(amount * 1000) / 1000);
      return;
    }
    this.humanScore = Math.round(amount * 1000) / 1000;
    this.humanKeep = true;
    this.motionNow = true;
    this.qualifiedMs = Math.max(this.qualifiedMs, this.minSeconds * 1000);
    this.lastQualifyAt = Date.now();
    this.armedUntil = Date.now() + this.holdMs;
    if (!this.child) this.openSegment(true);
  }

  setMode(mode: LiveRecordMode) {
    const next = mode === "motion" ? "motion" : mode === "off" ? "off" : "always";
    this.mode = next;
    this.trigger = next === "motion" ? "motion" : "always";
    this.applyMotionRules();
    if (next === "motion") {
      if (this.child) this.armedUntil = Date.now() + this.holdMs;
    } else {
      this.armedUntil = 0;
      this.motionNow = false;
      this.motionPercent = 0;
      this.qualifiedMs = 0;
      this.lastQualifyAt = 0;
      this.humanHit = false;
      this.humanScore = 0;
      this.humanSeenAt = 0;
      this.humanKeep = false;
      this.humanGroupRel = null;
      this.lastHumanScanAt = 0;
      this.preroll = [];
      this.prerollBytes = 0;
      this.audioPreroll = [];
      this.audioPrerollBytes = 0;
    }
  }

  sampleMotion(percent = 0) {
    if (this.closed || this.mode !== "motion") return;
    const amount = Math.max(0, Math.min(100, Number(percent) || 0));
    this.motionPercent = amount;
    const now = Date.now();
    const withinHold = now < this.armedUntil;
    if (amount > this.minPercent) {
      if (this.lastQualifyAt > 0) {
        const gap = now - this.lastQualifyAt;
        if (gap > 0 && gap <= 1000) this.qualifiedMs += gap;
      }
      this.lastQualifyAt = now;
      this.motionNow = true;
      const wasRecording = Boolean(this.child);
      this.armedUntil = now + this.holdMs;
      if (!wasRecording) this.openSegment(true);
    } else if (withinHold && amount > this.holdPercent) {
      /* Softer floor only extends the current hold. An open file must not keep itself alive. */
      this.motionNow = true;
      this.armedUntil = now + this.holdMs;
    } else if (!withinHold) {
      this.motionNow = false;
    }
    this.pushGraph(amount);
  }

  /* Kept for older call sites. */
  noteMotion(percent = 0) {
    this.sampleMotion(percent);
  }

  status(root?: string): LiveRecordStatus {
    const full = this.partial || this.finalPath;
    const holding = this.mode === "motion" && Date.now() < this.armedUntil;
    const qualifiedSeconds = Math.round(this.qualifiedMs / 100) / 10;
    const motionQualified = this.mode === "motion"
      && (this.humanKeep || this.qualifiedMs >= this.minSeconds * 1000);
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
        humanDetected: this.personVisible(),
        humanScore: this.personVisible() ? this.humanScore : 0,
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
      humanDetected: this.personVisible(),
      humanScore: this.personVisible() ? this.humanScore : 0,
    };
  }

  private releaseQuietSegment() {
    if (this.closed || this.mode !== "motion" || !this.child || this.quietDue) return;
    if (Date.now() < this.armedUntil) return;
    this.quietDue = true;
    this.motionNow = false;
    this.lastQualifyAt = 0;
    this.rotating = this.rotating.then(async () => {
      try {
        if (this.child && Date.now() >= this.armedUntil) await this.closeSegment();
      } finally {
        this.quietDue = false;
      }
    });
  }

  private scheduleSegmentSpin() {
    if (this.segmentDue || !this.child) return;
    if (Date.now() - this.started < LIVE_SEGMENT_SECONDS * 1000) return;
    this.segmentDue = true;
    this.rotating = this.rotating.then(async () => {
      this.segmentDue = false;
      if (this.closed || !this.child) return;
      if (Date.now() - this.started < LIVE_SEGMENT_SECONDS * 1000) return;
      const keepOpen = this.mode === "always" || Date.now() < this.armedUntil;
      await this.closeSegment();
      if (!this.closed && keepOpen) this.openSegment(false);
    });
  }

  write(chunk: Buffer) {
    if (this.closed || !chunk.length || this.mode === "off") return;

    if (this.mode === "motion") {
      this.pushPreroll(chunk);
      const now = Date.now();
      if (now >= this.armedUntil) {
        this.releaseQuietSegment();
        return;
      }
    }

    if (this.child && Date.now() - this.started >= LIVE_SEGMENT_SECONDS * 1000) this.scheduleSegmentSpin();

    if (!this.child || this.child.stdin?.destroyed) {
      if (this.mode === "motion" && Date.now() >= this.armedUntil) return;
      if (this.closed) return;
      this.openSegment(false);
    }
    const activeStdin = this.child?.stdin;
    if (!activeStdin || activeStdin.destroyed) return;
    activeStdin.write(chunk);
  }

  writeAudio(chunk: Buffer) {
    if (this.closed || !chunk.length || this.mode === "off") return;
    if (this.mode === "motion") {
      this.pushAudioPreroll(chunk);
      if (Date.now() >= this.armedUntil) return;
    }
    const pipe = this.audioInput();
    if (!pipe || pipe.destroyed) return;
    pipe.write(chunk);
  }

  async stop() {
    this.closed = true;
    if (this.quietTimer) clearInterval(this.quietTimer);
    this.quietTimer = null;
    this.armedUntil = 0;
    this.motionNow = false;
    await this.rotating;
    await this.closeSegment();
    if (active === this) active = null;
  }

  private pushPreroll(chunk: Buffer) {
    this.preroll.push({ at: Date.now(), data: chunk });
    this.prerollBytes += chunk.length;
    while (this.prerollBytes > PREROLL_MAX_BYTES && this.preroll.length > 1) {
      const dropped = this.preroll.shift();
      if (dropped) this.prerollBytes -= dropped.data.length;
    }
    const oldest = this.preroll[0]?.at ?? 0;
    while (this.audioPreroll.length > 1 && oldest && this.audioPreroll[0].at < oldest) {
      const dropped = this.audioPreroll.shift();
      if (dropped) this.audioPrerollBytes -= dropped.data.length;
    }
  }

  private pushAudioPreroll(chunk: Buffer) {
    this.audioPreroll.push({ at: Date.now(), data: chunk });
    this.audioPrerollBytes += chunk.length;
    while (this.audioPrerollBytes > AUDIO_PREROLL_MAX_BYTES && this.audioPreroll.length > 1) {
      const dropped = this.audioPreroll.shift();
      if (dropped) this.audioPrerollBytes -= dropped.data.length;
    }
  }

  private audioInput(): Writable | null {
    const pipe = this.child?.stdio[3];
    if (!pipe || typeof pipe === "number") return null;
    return pipe as Writable;
  }

  private flushPreroll() {
    const video = this.child?.stdin;
    const audio = this.audioInput();
    if (!this.audioPreroll.length) audio?.write(Buffer.alloc(Math.floor(AUDIO_RATE / 5)));
    const videoStart = this.preroll[0]?.at ?? 0;
    const audioStart = this.audioPreroll[0]?.at ?? 0;
    if (video && audio && videoStart && audioStart > videoStart + 40) {
      const samples = Math.round(((audioStart - videoStart) / 1000) * AUDIO_RATE);
      if (samples > 0) audio.write(Buffer.alloc(samples * 2));
    }
    while (this.audioPreroll.length && videoStart && this.audioPreroll[0].at + 40 < videoStart) {
      const dropped = this.audioPreroll.shift();
      if (dropped) this.audioPrerollBytes -= dropped.data.length;
    }
    for (const piece of this.preroll) video?.write(piece.data);
    for (const piece of this.audioPreroll) audio?.write(piece.data);
    this.preroll = [];
    this.prerollBytes = 0;
    this.audioPreroll = [];
    this.audioPrerollBytes = 0;
  }

  private pushGraph(percent: number) {
    if (!this.child || !this.started) return;
    const now = Date.now();
    const t = Math.max(0, now - this.started);
    const p = Math.round(percent * 10) / 10;
    if (this.graph.length) {
      const last = this.graph[this.graph.length - 1];
      if (now - this.lastGraphAt < GRAPH_MIN_GAP_MS && last.p === p) return;
    }
    this.lastGraphAt = now;
    this.graph.push({ t, p });
    if (this.graph.length > GRAPH_MAX_POINTS) this.graph.splice(0, this.graph.length - GRAPH_MAX_POINTS);
  }

  private openSegment(flushPreroll: boolean) {
    if (this.child) return;
    this.finalPath = nextLivePath(this.outDir);
    this.partial = `${this.finalPath}.partial.mp4`;
    this.started = Date.now();
    this.clipId = randomUUID();
    this.graph = [];
    this.lastGraphAt = 0;
    /* Microphone is 8 kHz PCM on a second pipe so the saved clip keeps the picture and the sound. */
    this.child = spawn(ffmpegBin(), [
      "-hide_banner", "-loglevel", "error",
      "-fflags", "+genpts",
      "-f", this.videoFormat, "-i", "pipe:0",
      "-f", "s16le", "-ar", String(AUDIO_RATE), "-ac", "1", "-i", "pipe:3",
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", "copy",
      "-c:a", "aac", "-b:a", "64k",
      "-metadata", `comment=${COMMENT}`,
      "-metadata", `description=${COMMENT}`,
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
      "-f", "mp4",
      this.partial,
    ], { stdio: ["pipe", "ignore", "pipe", "pipe"], windowsHide: true });
    this.child.stdin?.on("error", () => undefined);
    this.audioInput()?.on("error", () => undefined);
    let error = "";
    this.child.stderr?.on("data", (chunk: Buffer) => {
      error = (error + chunk.toString()).slice(-400);
    });
    this.child.on("error", () => undefined);
    this.child.on("close", (code) => {
      if (code && code !== 255 && error) console.error(error.trim());
    });
    if (flushPreroll) this.flushPreroll();
    else this.audioInput()?.write(Buffer.alloc(AUDIO_RATE / 5));
  }

  private closeSegment(): Promise<void> {
    const child = this.child;
    const partial = this.partial;
    const finalPath = this.finalPath;
    const trigger = this.trigger;
    const qualifiedMs = this.qualifiedMs;
    const minMs = this.minSeconds * 1000;
    const clipId = this.clipId || randomUUID();
    const startedAt = this.started;
    const graph = this.graph.slice();
    const minPercent = this.minPercent;
    const minSeconds = this.minSeconds;
    const humanKeep = this.humanKeep;
    const humanScore = this.humanScore;
    const audio = this.audioInput();
    this.child = null;
    this.partial = "";
    this.qualifiedMs = 0;
    this.lastQualifyAt = 0;
    this.humanHit = false;
    this.humanScore = 0;
    this.humanSeenAt = 0;
    this.humanKeep = false;
    this.humanGroupRel = null;
    this.lastHumanScanAt = 0;
    this.clipId = "";
    this.graph = [];
    this.lastGraphAt = 0;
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
          const keep = trigger !== "motion" || humanKeep || qualifiedMs >= minMs;
          if (keep && fs.existsSync(partial) && fs.statSync(partial).size > 4096) {
            fs.renameSync(partial, finalPath);
            const qualifiedSeconds = Math.round(qualifiedMs / 100) / 10;
            writeOrigin(finalPath, "live", {
              trigger,
              id: clipId,
              motionQualifiedSeconds: qualifiedSeconds,
              motionMinSeconds: minSeconds,
              motionMinPercent: minPercent,
              humanDetected: humanKeep,
              humanScore: humanKeep ? humanScore : 0,
              ...(this.cameraId > 0 ? { cameraId: this.cameraId } : {}),
            });
            const rel = path.relative(this.outDir, finalPath).split(path.sep).join("/");
            const day = path.basename(path.dirname(finalPath));
            appendCctvClip(path.dirname(finalPath), day, {
              id: clipId,
              file: rel,
              trigger,
              startedAt: new Date(startedAt || Date.now()).toISOString(),
              endedAt: new Date().toISOString(),
              motionMinPercent: minPercent,
              motionMinSeconds: minSeconds,
              qualifiedSeconds,
              graph,
              humanDetected: humanKeep,
              humanScore: humanKeep ? humanScore : 0,
            });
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
        audio?.end();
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
