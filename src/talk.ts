import { encodeImaBlock } from "./ima-adpcm.js";
import { encryptAudio, openCamera, type CameraConfig, type CameraSocket } from "./session.js";

const SAMPLES = 505;
const BLOCK = SAMPLES * 2;
const MAX_PENDING = 8000 * 2;

export interface TalkAuth {
  config: CameraConfig;
  ticket: number;
  version: number;
  key: Buffer;
}

class TalkLink {
  private socket: CameraSocket | null = null;
  private pending = Buffer.alloc(0);
  private frameId = 0;
  private queue: Promise<void> = Promise.resolve();
  private keepalive: NodeJS.Timeout | null = null;
  private idle: NodeJS.Timeout | null = null;
  private limit: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(readonly auth: TalkAuth) {}

  get alive() {
    return !this.stopped && this.socket !== null;
  }

  async start() {
    const { config, ticket } = this.auth;
    const packet = Buffer.alloc(256);
    packet.writeUInt32LE(377, 0);
    packet.writeUInt32LE(config.deviceId, 4);
    packet.writeUInt32LE(ticket >>> 0, 8);
    const socket = await openCamera(config.host, config.port, 5000);
    if (this.stopped) {
      socket.close();
      return;
    }
    this.socket = socket;
    try {
      await socket.write(packet);
      const reply = await socket.read(16, 5000);
      const command = reply.readUInt32LE(0);
      const result = reply.readInt32LE(4);
      if (command !== 477 || result !== 1001) throw new Error(`camera refused talk (${command}/${result})`);
    } catch (error) {
      this.stop();
      throw error;
    }
    if (this.stopped) return;
    socket.idle(8000);
    this.keepalive = setInterval(() => {
      const beat = Buffer.alloc(16);
      beat.writeUInt32LE(188, 0);
      void this.socket?.write(beat).catch(() => this.stop());
    }, 3000);
    this.keepalive.unref?.();
    this.limit = setTimeout(() => this.stop(), 120_000);
    this.limit.unref?.();
    this.bump();
  }

  push(pcm: Buffer) {
    if (!this.socket) return;
    this.bump();
    this.pending = Buffer.concat([this.pending, pcm]);
    if (this.pending.length % 2) this.pending = this.pending.subarray(0, this.pending.length - 1);
    if (this.pending.length > MAX_PENDING) this.pending = this.pending.subarray(this.pending.length - MAX_PENDING);
    const blocks: Buffer[] = [];
    while (this.pending.length >= BLOCK) {
      const ima = encodeImaBlock(this.pending.subarray(0, BLOCK));
      this.pending = this.pending.subarray(BLOCK);
      if (ima) blocks.push(ima);
    }
    if (!blocks.length) return;
    const socket = this.socket;
    this.queue = this.queue.catch(() => undefined).then(async () => {
      try {
        for (const block of blocks) {
          if (this.socket !== socket) return;
          await this.writeBlock(socket, block);
        }
      } catch {
        this.stop();
      }
    });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.keepalive) clearInterval(this.keepalive);
    if (this.idle) clearTimeout(this.idle);
    if (this.limit) clearTimeout(this.limit);
    this.keepalive = null;
    this.idle = null;
    this.limit = null;
    const socket = this.socket;
    this.socket = null;
    this.pending = Buffer.alloc(0);
    socket?.close();
    if (link === this) link = null;
  }

  private bump() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), 2000);
    this.idle.unref?.();
  }

  private async writeBlock(socket: CameraSocket, block: Buffer) {
    const version = this.auth.version;
    const payload = version >= 31 || version === 0 ? encryptAudio(block, this.auth.key) : block;
    const frameId = this.frameId;
    this.frameId = (this.frameId + 1) & 0xff;
    let offset = 0;
    const total = Math.max(1, Math.ceil(payload.length / 496));
    for (let current = 0; current < total; current += 1) {
      const slice = payload.subarray(offset, offset + 496);
      offset += slice.length;
      const packet = Buffer.alloc(16 + slice.length);
      packet.writeUInt32LE(180, 0);
      packet[4] = total;
      packet[5] = current;
      packet[6] = 22;
      packet.writeUInt16LE(slice.length, 13);
      packet[15] = frameId;
      slice.copy(packet, 16);
      await socket.write(packet);
    }
  }
}

let link: TalkLink | null = null;
let pending: TalkLink | null = null;
let opening: Promise<TalkLink> | null = null;

export async function pushTalkPcm(auth: TalkAuth, pcm: Buffer): Promise<void> {
  if (!pcm.length) return;
  if (!link?.alive || link.auth.ticket !== auth.ticket) {
    if (!opening) {
      stopTalk();
      const next = new TalkLink(auth);
      pending = next;
      const mine = next.start().then(() => {
        if (!next.alive) return next;
        link = next;
        if (pending === next) pending = null;
        return next;
      }).finally(() => {
        if (opening === mine) opening = null;
      });
      opening = mine;
    }
    const active = await opening;
    if (!active?.alive) return;
    active.push(pcm);
    return;
  }
  link.push(pcm);
}

export function stopTalk() {
  opening = null;
  const current = link;
  const starting = pending;
  link = null;
  pending = null;
  current?.stop();
  if (starting !== current) starting?.stop();
}
