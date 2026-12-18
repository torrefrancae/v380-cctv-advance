import type { ServerResponse } from "node:http";
import { pcmFromIma } from "./ima-adpcm.js";
import { decryptAudio } from "./session.js";

const clients = new Set<{ res: ServerResponse; cameraId: number }>();

function writePcm(pcm: Buffer, cameraId: number) {
  for (const client of clients) {
    if (client.cameraId !== cameraId) continue;
    if (client.res.writableEnded || client.res.destroyed) {
      clients.delete(client);
      continue;
    }
    if (client.res.writableLength > 32000) continue;
    client.res.write(pcm);
  }
}

export function publishLivePcm(pcm: Buffer, cameraId: number) {
  if (pcm.length && cameraId > 0) writePcm(pcm, cameraId);
}

export function livePcm(payload: Buffer, key: Buffer, cameraId = 0): Buffer | null {
  if (payload.length < 16) return null;
  const pcm = pcmFromIma(decryptAudio(payload, key));
  if (pcm) publishLivePcm(pcm, cameraId);
  return pcm;
}

export function closeLiveAudio(cameraId = 0) {
  for (const client of clients) {
    if (cameraId && client.cameraId !== cameraId) continue;
    clients.delete(client);
    if (!client.res.writableEnded) client.res.end();
  }
}

export function streamLiveAudio(res: ServerResponse, close: AbortSignal, cameraId = 0): Promise<void> {
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
    "x-audio-format": "s16le",
    "x-audio-rate": "8000",
    "x-audio-channels": "1",
  });
  res.flushHeaders?.();
  const client = { res, cameraId };
  clients.add(client);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clients.delete(client);
      if (!res.writableEnded) res.end();
      resolve();
    };
    close.addEventListener("abort", finish, { once: true });
    res.on("close", finish);
  });
}
