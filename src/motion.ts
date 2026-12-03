export interface MotionSample {
  motion: boolean;
  score: number;
}

/* Compare low-res gray frames. sensitivity 100 = easiest to trigger. */
export class MotionDetector {
  private prev: Buffer | null = null;
  private width = 0;
  private height = 0;

  constructor(private sensitivity = 100) {}

  setSensitivity(value: number) {
    this.sensitivity = Math.max(0, Math.min(100, Math.round(value)));
  }

  reset() {
    this.prev = null;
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

  ingest(frame: Buffer): MotionSample {
    const expect = this.frameBytes();
    if (!expect || frame.length < expect) return { motion: false, score: 0 };
    const view = frame.subarray(0, expect);
    if (!this.prev || this.prev.length !== expect) {
      this.prev = Buffer.from(view);
      return { motion: false, score: 0 };
    }
    const sensitivity = this.sensitivity / 100;
    const pixelFloor = Math.round(28 - sensitivity * 22);
    const ratioNeed = 0.12 - sensitivity * 0.118;
    let changed = 0;
    let energy = 0;
    const prev = this.prev;
    for (let i = 0; i < expect; i += 1) {
      const delta = Math.abs(view[i] - prev[i]);
      energy += delta;
      if (delta >= pixelFloor) changed += 1;
    }
    this.prev = Buffer.from(view);
    const score = changed / expect;
    const mean = energy / expect / 255;
    const motion = score >= ratioNeed || mean >= (0.04 - sensitivity * 0.035);
    return { motion, score: Math.round(score * 1000) / 1000 };
  }
}
