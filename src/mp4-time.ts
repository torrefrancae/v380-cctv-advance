import fs from "node:fs";

interface Mp4Facts {
  seconds: number;
  audio: boolean;
}

const cache = new Map<string, Mp4Facts>();

function secondsAt(buf: Buffer, body: number): number {
  if (body >= buf.length) return 0;
  const version = buf[body];
  if (version === 0 && body + 20 <= buf.length) {
    const scale = buf.readUInt32BE(body + 12);
    const duration = buf.readUInt32BE(body + 16);
    if (scale > 0 && scale < 1_000_000) return duration / scale;
  }
  if (version === 1 && body + 32 <= buf.length) {
    const scale = buf.readUInt32BE(body + 20);
    const duration = Number(buf.readBigUInt64BE(body + 24));
    if (scale > 0 && scale < 1_000_000) return duration / scale;
  }
  return 0;
}

function fromBuffer(buf: Buffer): number {
  let at = 0;
  while (at < buf.length) {
    const found = buf.indexOf("mvhd", at);
    if (found < 0) return 0;
    const seconds = secondsAt(buf, found + 4);
    if (seconds > 0 && seconds < 6 * 60 * 60) return seconds;
    at = found + 4;
  }
  return 0;
}

/* hdlr is a full box: 8 bytes of version and flags, then the 4-byte handler. soun is audio. */
function soundIn(buf: Buffer): boolean {
  let at = 0;
  while (at + 16 <= buf.length) {
    const found = buf.indexOf("hdlr", at);
    if (found < 4 || found + 16 > buf.length) return false;
    const size = buf.readUInt32BE(found - 4);
    const handler = buf.toString("latin1", found + 12, found + 16);
    if (size >= 33 && size <= 256 && handler === "soun") return true;
    at = found + 4;
  }
  return false;
}

function readFacts(file: string, size: number): Mp4Facts {
  const fd = fs.openSync(file, "r");
  try {
    const take = Math.min(size, 1024 * 1024);
    const head = Buffer.alloc(take);
    fs.readSync(fd, head, 0, take, 0);
    let seconds = fromBuffer(head);
    let audio = soundIn(head);
    if (size > take && (!seconds || !audio)) {
      const tail = Buffer.alloc(take);
      fs.readSync(fd, tail, 0, take, size - take);
      if (!seconds) seconds = fromBuffer(tail);
      if (!audio) audio = soundIn(tail);
    }
    return { seconds, audio };
  } catch {
    return { seconds: 0, audio: false };
  } finally {
    fs.closeSync(fd);
  }
}

export function mp4Facts(file: string, size: number, mtimeMs: number): Mp4Facts {
  const key = `${file}\0${size}\0${mtimeMs}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const facts = size > 4096 ? readFacts(file, size) : { seconds: 0, audio: false };
  cache.set(key, facts);
  return facts;
}

export function mp4Seconds(file: string, size: number, mtimeMs: number): number {
  return mp4Facts(file, size, mtimeMs).seconds;
}
