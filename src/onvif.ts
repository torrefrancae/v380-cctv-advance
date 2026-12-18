import crypto from "node:crypto";
import dgram from "node:dgram";
import os from "node:os";

export interface OnvifCamera {
  id: number;
  name: string;
  host: string;
  port: number;
  rtspPath: string;
  protocol: "rtsp";
  lenses: 1;
}

function probePacket(): Buffer {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
  <e:Header>
    <w:MessageID>uuid:${crypto.randomUUID()}</w:MessageID>
    <w:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>
    <w:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>
  </e:Header>
  <e:Body>
    <d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe>
  </e:Body>
</e:Envelope>`;
  return Buffer.from(xml);
}

function stableId(key: string): number {
  const hash = crypto.createHash("sha1").update(key).digest();
  const id = hash.readUInt32BE(0) & 0x7fffffff;
  return id < 1000 ? id + 1_000_000 : id;
}

function scopeName(scopes: string): string {
  const raw = scopes.match(/onvif:\/\/www\.onvif\.org\/name\/([^\s<]+)/)?.[1] || "";
  const name = decodeURIComponent(raw).replace(/[_-]+/g, " ").trim();
  return name || "IP Camera";
}

function macOf(text: string): string {
  return text.match(/([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i)?.[1]?.toLowerCase() || "";
}

function splitRtsp(uri: string): { host: string; port: number; path: string } | null {
  const match = uri.match(/^rtsp:\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?(\/[^?\s]*)?/i);
  if (!match?.[1]) return null;
  return { host: match[1], port: match[2] ? Number(match[2]) : 554, path: match[3] || "/" };
}

async function soap(url: string, body: string): Promise<string> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/soap+xml; charset=utf-8" },
    body,
    signal: AbortSignal.timeout(4000),
  });
  const text = await response.text();
  if (!text.includes("Envelope")) throw new Error(`camera replied ${response.status}`);
  return text;
}

function profileTokens(xml: string): string[] {
  const marks: Array<{ token: string; at: number }> = [];
  for (const match of xml.matchAll(/<(?:\w+:)?Profiles?\b[^>]*token="([^"]+)"/g)) {
    if (match[1] && match.index != null) marks.push({ token: match[1], at: match.index });
  }
  const found = marks.map((mark, index) => {
    const slice = xml.slice(mark.at, marks[index + 1]?.at ?? mark.at + 5000);
    const width = Number(slice.match(/<(?:\w+:)?Width>(\d+)<\/(?:\w+:)?Width>/)?.[1] || 0);
    return { token: mark.token, width };
  });
  found.sort((a, b) => b.width - a.width);
  return [...new Set(found.map((item) => item.token))];
}

async function streamUri(mediaUrl: string, token: string): Promise<string> {
  const xml = await soap(mediaUrl, `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">
  <s:Body>
    <trt:GetStreamUri>
      <trt:StreamSetup>
        <tt:Stream>RTP-Unicast</tt:Stream>
        <tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport>
      </trt:StreamSetup>
      <trt:ProfileToken>${token}</trt:ProfileToken>
    </trt:GetStreamUri>
  </s:Body>
</s:Envelope>`);
  return xml.match(/rtsp:\/\/[^<\s]+/i)?.[0] || "";
}

async function describe(xaddr: string, scopes: string, endpoint: string): Promise<OnvifCamera | null> {
  const device = xaddr.split(/\s+/)[0] || "";
  if (!device.startsWith("http")) return null;
  const media = device.includes("device_service") ? device.replace("device_service", "media_service") : device;
  const profiles = await soap(media, `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:trt="http://www.onvif.org/ver10/media/wsdl">
  <s:Body><trt:GetProfiles/></s:Body>
</s:Envelope>`);
  let uri = "";
  for (const token of profileTokens(profiles)) {
    uri = await streamUri(media, token);
    if (uri) break;
  }
  const parts = splitRtsp(uri);
  if (!parts) return null;
  const mac = macOf(`${endpoint} ${scopes}`);
  return {
    id: stableId(mac || parts.host),
    name: scopeName(scopes),
    host: parts.host,
    port: parts.port,
    rtspPath: parts.path,
    protocol: "rtsp",
    lenses: 1,
  };
}

function localNets(): Array<{ address: string; broadcast: string }> {
  const nets: Array<{ address: string; broadcast: string }> = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const ip = entry.address.split(".").map(Number);
      const mask = entry.netmask.split(".").map(Number);
      const broadcast = ip.map((part, index) => (part & mask[index]!) | (255 - mask[index]!)).join(".");
      nets.push({ address: entry.address, broadcast });
    }
  }
  return nets;
}

function listen(timeoutMs: number): Promise<Array<{ xaddr: string; scopes: string; endpoint: string }>> {
  return new Promise((resolve) => {
    const found = new Map<string, { xaddr: string; scopes: string; endpoint: string }>();
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      socket.close();
      resolve([...found.values()]);
    };
    socket.on("error", (error) => console.error("onvif discover", error.message));
    socket.on("message", (msg) => {
      const text = msg.toString("utf8");
      if (!text.includes("ProbeMatch") && !text.includes("XAddrs")) return;
      const xaddr = text.match(/XAddrs[^>]*>([^<]+)/)?.[1]?.trim() || "";
      if (!xaddr) return;
      const scopes = text.match(/Scopes[^>]*>([^<]+)/)?.[1] || "";
      const endpoint = text.match(/Address[^>]*>([^<]+)/)?.[1] || "";
      found.set(xaddr, { xaddr, scopes, endpoint });
    });
    socket.bind(0, () => {
      const packet = probePacket();
      try { socket.setMulticastTTL(2); } catch { /* default ttl still reaches the local network */ }
      try { socket.setBroadcast(true); } catch { /* multicast may still answer */ }
      const nets = localNets();
      socket.send(packet, 3702, "239.255.255.250");
      for (const net of nets) socket.send(packet, 3702, net.broadcast);
    });
    setTimeout(finish, timeoutMs);
  });
}

/** ONVIF cameras on this LAN. Each one is a single lens, not a stacked V380 picture. */
export async function discoverOnvif(timeoutMs = 2000): Promise<OnvifCamera[]> {
  const replies = await listen(timeoutMs);
  const cameras: OnvifCamera[] = [];
  const seen = new Set<string>();
  for (const reply of replies) {
    try {
      const camera = await describe(reply.xaddr, reply.scopes, reply.endpoint);
      if (!camera || seen.has(camera.host)) continue;
      seen.add(camera.host);
      cameras.push(camera);
    } catch (error) {
      console.error("onvif", error instanceof Error ? error.message : error);
    }
  }
  return cameras;
}
