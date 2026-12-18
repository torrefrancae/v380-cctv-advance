import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { ffmpegBin } from "./app-root.js";
import type { CameraConfig } from "./session.js";

export type RtspCodec = "h264" | "hevc";

export function rtspUrl(config: Pick<CameraConfig, "host" | "port" | "username" | "password" | "rtspPath">): string {
  const path = config.rtspPath?.startsWith("/") ? config.rtspPath : `/${config.rtspPath || "live/ch00_0"}`;
  const auth = config.username
    ? `${encodeURIComponent(config.username)}:${encodeURIComponent(config.password || "")}@`
    : "";
  const port = config.port && config.port !== 554 ? `:${config.port}` : "";
  return `rtsp://${auth}${config.host}${port}${path}`;
}

function ffprobeBin(): string {
  const ffmpeg = ffmpegBin();
  if (ffmpeg === "ffmpeg") return "ffprobe";
  const probe = ffmpeg.replace(/ffmpeg(\.exe)?$/, "ffprobe$1");
  return fs.existsSync(probe) ? probe : "ffprobe";
}

export function probeRtsp(url: string): Promise<RtspCodec> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobeBin(), [
      "-v", "error",
      "-rtsp_transport", "tcp",
      "-timeout", "5000000",
      "-select_streams", "v:0",
      "-show_entries", "stream=codec_name",
      "-of", "csv=p=0",
      url,
    ], { windowsHide: true });
    let text = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Camera stream did not open"));
    }, 8000);
    child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const codec = text.trim().split(/\s+/)[0];
      if (codec === "h264" || codec === "hevc") {
        resolve(codec);
        return;
      }
      reject(new Error(code ? "Camera stream did not open" : `Unsupported picture format ${codec || "unknown"}`));
    });
  });
}

/** One RTSP pull: JPEG on stdout, gray motion on pipe 3, annex-B video on pipe 4, PCM on pipe 5. */
export function spawnRtspPull(url: string, codec: RtspCodec, withRecord: boolean): ChildProcess {
  const format = codec === "hevc" ? "hevc" : "h264";
  const bsf = codec === "hevc" ? "hevc_mp4toannexb" : "h264_mp4toannexb";
  const args = [
    "-hide_banner", "-loglevel", "error",
    "-rtsp_transport", "tcp",
    "-timeout", "5000000",
    "-fflags", "nobuffer",
    "-flags", "low_delay",
    "-probesize", "500000",
    "-analyzeduration", "500000",
    "-i", url,
    "-map", "0:v:0", "-an",
    "-vf", "scale=1280:-2,fps=8",
    "-q:v", "7",
    "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
  ];
  if (withRecord) {
    args.push(
      "-map", "0:v:0", "-an",
      "-vf", "fps=4,scale=160:90,format=gray",
      "-f", "rawvideo", "-pix_fmt", "gray", "pipe:3",
      "-map", "0:v:0", "-an", "-c", "copy",
      "-bsf:v", bsf,
      "-f", format, "pipe:4",
    );
  }
  args.push("-map", "0:a:0?", "-ac", "1", "-ar", "8000", "-f", "s16le", withRecord ? "pipe:5" : "pipe:3");
  return spawn(ffmpegBin(), args, {
    stdio: withRecord ? ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}
