export interface MotionSample {
  motion: boolean;
  score: number;
  percent: number;
}

/* Compare low-res gray frames. Higher sensitivity = easier to trigger above the min percent floor. */
export class MotionDetector {
  private prev: Buffer | null = null;
  private width = 0;
  private height = 0;
  private last: MotionSample = { motion: false, score: 0, percent: 0 };
  private minPercent = 2;

  constructor(private sensitivity = 2, minPercent = 2) {
    this.setMinPercent(minPercent);
  }

  setSensitivity(value: number) {
    this.sensitivity = Math.max(0, Math.min(100, Math.round(value)));
  }

  setMinPercent(value: number) {
    const n = Number(value);
    this.minPercent = Number.isFinite(n) ? Math.max(0.1, Math.min(100, n)) : 2;
  }

  reset() {
    this.prev = null;
    this.last = { motion: false, score: 0, percent: 0 };
  }

  resize(width: number, height: number) {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.prev = null;
  }

  frameBytes(): number {
    return Math.max(0, this.width * this.height);
  }

  lastSample(): MotionSample {
    return this.last;
  }

  /* Percent of pixels that changed enough vs the previous gray frame. */
  ingest(frame: Buffer): MotionSample {
    const expect = this.frameBytes();
    if (!expect || frame.length < expect) {
      this.last = { motion: false, score: 0, percent: 0 };
      return this.last;
    }
    const view = frame.subarray(0, expect);
    if (!this.prev || this.prev.length !== expect) {
      this.prev = Buffer.from(view);
      this.last = { motion: false, score: 0, percent: 0 };
      return this.last;
    }
    const sensitivity = this.sensitivity / 100;
    const pixelFloor = Math.round(40 - sensitivity * 34);
    let changed = 0;
    const prev = this.prev;
    for (let i = 0; i < expect; i += 1) {
      const delta = Math.abs(view[i] - prev[i]);
      if (delta >= pixelFloor) changed += 1;
    }
    this.prev = Buffer.from(view);
    const score = changed / expect;
    const percent = Math.min(100, Math.round(score * 1000) / 10);
    const motion = percent > this.minPercent;
    this.last = {
      motion,
      score: Math.round(score * 1000) / 1000,
      percent,
    };
    return this.last;
  }
}
