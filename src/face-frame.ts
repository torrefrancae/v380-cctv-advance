export interface PxBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How many 16:9 cameras are stacked in one tall still. */
export function stackPanelCount(width: number, height: number): number {
  if (width < 320 || height <= width) return 1;
  const expected = Math.round(width * 9 / 16);
  let best = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const count of [2, 3, 4]) {
    const panel = Math.floor(height / count);
    if (panel < 240) continue;
    if (Math.abs(height - panel * count) > count * 2) continue;
    const score = Math.abs(panel - expected);
    if (score < bestScore) {
      best = count;
      bestScore = score;
    }
  }
  return bestScore <= expected * 0.25 ? best : 1;
}

export function panelBox(width: number, height: number, count: number, index: number): PxBox {
  const panel = Math.floor(height / count);
  const y = index * panel;
  const bottom = index === count - 1 ? height : y + panel;
  return { x: 0, y, width, height: Math.max(1, bottom - y) };
}

/* Person boxes below this size were furniture and door edges, and the face model
   then reported a high score on the tiny crop. Tuned on 640-wide stacked stills. */
export function usablePerson(box: PxBox, score: number, imageWidth: number): boolean {
  const scale = Math.max(0.5, imageWidth / 640);
  return score >= 0.4 && box.width >= 60 * scale && box.height >= 100 * scale;
}

/** Upper part of a person box, where the face sits, with a little padding. */
export function headBox(person: PxBox, imageWidth: number, imageHeight: number): PxBox {
  const left = person.x - person.width * 0.15;
  const top = person.y - person.height * 0.05;
  const right = person.x + person.width * 1.15;
  const bottom = person.y + person.height * 0.45;
  const x = Math.max(0, left);
  const y = Math.max(0, top);
  return {
    x,
    y,
    width: Math.max(1, Math.min(imageWidth, right) - x),
    height: Math.max(1, Math.min(imageHeight, bottom) - y),
  };
}

export function sliceRgb(
  rgba: Uint8Array,
  fullWidth: number,
  fullHeight: number,
  box: PxBox,
): { rgb: Uint8Array; width: number; height: number; x: number; y: number } | null {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(fullWidth, Math.ceil(box.x + box.width));
  const y1 = Math.min(fullHeight, Math.ceil(box.y + box.height));
  const width = x1 - x0;
  const height = y1 - y0;
  if (width < 48 || height < 48) return null;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const src = ((y0 + y) * fullWidth + x0) * 4;
    const dst = y * width * 3;
    for (let x = 0; x < width; x += 1) {
      const si = src + x * 4;
      const di = dst + x * 3;
      rgb[di] = rgba[si];
      rgb[di + 1] = rgba[si + 1];
      rgb[di + 2] = rgba[si + 2];
    }
  }
  return { rgb, width, height, x: x0, y: y0 };
}

/** Eyes level, nose and mouth below them. Drops boxes on a back or a shoulder. */
export function faceLandmarksOk(marks: Array<Array<number>>): boolean {
  if (marks.length < 4) return false;
  const rightEye = marks[0];
  const leftEye = marks[1];
  const nose = marks[2];
  const mouth = marks[3];
  if (rightEye.length < 2 || leftEye.length < 2 || nose.length < 2 || mouth.length < 2) return false;
  const dx = Math.abs(leftEye[0] - rightEye[0]);
  const dy = Math.abs(leftEye[1] - rightEye[1]);
  if (dy > Math.max(3, dx * 1.15)) return false;
  const eyeY = (rightEye[1] + leftEye[1]) / 2;
  if (nose[1] < eyeY - 3) return false;
  if (mouth[1] < eyeY + 2) return false;
  return true;
}

export function shiftBox(box: PxBox, dx: number, dy: number): PxBox {
  return { x: box.x + dx, y: box.y + dy, width: box.width, height: box.height };
}

function boxIoU(a: PxBox, b: PxBox): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  const union = a.width * a.height + b.width * b.height - inter;
  return union <= 0 ? 0 : inter / union;
}

export function dedupeFaces<T extends { box: PxBox; score: number }>(items: T[]): T[] {
  const sorted = items.slice().sort((a, b) => b.score - a.score);
  const kept: T[] = [];
  for (const item of sorted) {
    if (kept.some((other) => boxIoU(other.box, item.box) > 0.4)) continue;
    kept.push(item);
    if (kept.length >= 6) break;
  }
  return kept;
}
