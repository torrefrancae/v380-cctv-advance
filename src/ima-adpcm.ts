const STEP = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

const INDEX = [-1, -1, -1, -1, 2, 4, 6, 8];

function clamp16(value: number): number {
  if (value > 32767) return 32767;
  if (value < -32768) return -32768;
  return value;
}

function nibbleSample(sample: number, stepIndex: number, nibble: number): { sample: number; stepIndex: number } {
  const step = STEP[stepIndex] ?? STEP[0];
  let diff = step >> 3;
  if (nibble & 4) diff += step;
  if (nibble & 2) diff += step >> 1;
  if (nibble & 1) diff += step >> 2;
  const next = clamp16((nibble & 8) ? sample - diff : sample + diff);
  const index = Math.max(0, Math.min(88, stepIndex + (INDEX[nibble & 7] ?? -1)));
  return { sample: next, stepIndex: index };
}

/** Microsoft IMA ADPCM block: predictor, step index, reserved, then low nibble first. */
export function decodeImaBlock(block: Buffer): Int16Array | null {
  if (block.length < 4) return null;
  let sample = block.readInt16LE(0);
  let stepIndex = Math.max(0, Math.min(88, block[2]));
  const nibbles = (block.length - 4) * 2;
  const out = new Int16Array(1 + nibbles);
  out[0] = sample;
  let at = 1;
  for (let i = 4; i < block.length; i += 1) {
    const byte = block[i];
    const low = nibbleSample(sample, stepIndex, byte & 0x0f);
    sample = low.sample;
    stepIndex = low.stepIndex;
    out[at] = sample;
    at += 1;
    const high = nibbleSample(sample, stepIndex, byte >> 4);
    sample = high.sample;
    stepIndex = high.stepIndex;
    out[at] = sample;
    at += 1;
  }
  return out;
}

export function pcmFromIma(block: Buffer): Buffer | null {
  const samples = decodeImaBlock(block);
  if (!samples) return null;
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) out.writeInt16LE(samples[i], i * 2);
  return out;
}

/* 505 mono samples: the first is the predictor, then 504 nibbles, low nibble first. */
export function encodeImaBlock(pcm: Buffer): Buffer | null {
  if (pcm.length !== 1010) return null;
  let sample = pcm.readInt16LE(0);
  let stepIndex = 0;
  const out = Buffer.alloc(256);
  out.writeInt16LE(sample, 0);
  out[2] = 0;
  for (let i = 1; i < 505; i += 1) {
    const step = STEP[stepIndex] ?? STEP[0];
    let diff = pcm.readInt16LE(i * 2) - sample;
    let code = 0;
    if (diff < 0) {
      code = 8;
      diff = -diff;
    }
    let delta = step >> 3;
    if (diff >= step) {
      code |= 4;
      diff -= step;
      delta += step;
    }
    if (diff >= (step >> 1)) {
      code |= 2;
      diff -= step >> 1;
      delta += step >> 1;
    }
    if (diff >= (step >> 2)) {
      code |= 1;
      delta += step >> 2;
    }
    const next = nibbleSample(sample, stepIndex, code);
    sample = next.sample;
    stepIndex = next.stepIndex;
    const at = 4 + ((i - 1) >> 1);
    if ((i - 1) % 2 === 0) out[at] = code;
    else out[at] |= code << 4;
  }
  return out;
}
