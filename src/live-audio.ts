import type { ServerResponse } from "node:http";
import { pcmFromIma } from "./ima-adpcm.js";
import { decryptAudio } from "./session.js";

const clients = new Set<ServerResponse>();

export function livePcm(payload: Buffer, key: Buffer): Buffer | null {
  if (payload.length < 16) return null;
  const pcm = pcmFromIma(decryptAudio(payload, key));
  if (!pcm || !clients.size) return pcm;
  for (const res of clients) {
    if (res.writableEnded || res.destroyed) {
      clients.delete(res);
      continue;
    }
    if (res.writableLength > 32000) continue;
    res.write(pcm);
  }
  return pcm;
}

export function closeLiveAudio() {
  for (const res of clients) {
    if (!res.writableEnded) res.end();
  }
  clients.clear();
}

export function streamLiveAudio(res: ServerResponse, close: AbortSignal): Promise<void> {
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
    "x-audio-format": "s16le",
    "x-audio-rate": "8000",
    "x-audio-channels": "1",
  });
  res.flushHeaders?.();
  clients.add(res);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clients.delete(res);
      if (!res.writableEnded) res.end();
      resolve();
    };
    close.addEventListener("abort", finish, { once: true });
    res.on("close", finish);
  });
}
