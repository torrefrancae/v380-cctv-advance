import { execFile } from "node:child_process";
import fs from "node:fs";

function seat(): { uid: string; env: NodeJS.ProcessEnv } | null {
  const own = typeof process.getuid === "function" ? process.getuid() : 0;
  if (own > 0) {
    const dir = process.env.XDG_RUNTIME_DIR || `/run/user/${own}`;
    if (!fs.existsSync(`${dir}/pipewire-0`)) return null;
    return { uid: String(own), env: { ...process.env, XDG_RUNTIME_DIR: dir } };
  }
  try {
    for (const name of fs.readdirSync("/run/user")) {
      if (!/^\d+$/.test(name)) continue;
      if (!fs.existsSync(`/run/user/${name}/pipewire-0`)) continue;
      return { uid: name, env: { ...process.env, XDG_RUNTIME_DIR: `/run/user/${name}` } };
    }
  } catch {
    /* This machine has no desktop audio session. */
  }
  return null;
}

/** Clear a sink mute left by the old shared switch. Live and clip levels stay in the page. */
export function unmuteMachineSpeakers(): void {
  if (process.platform === "win32") return;
  const audio = seat();
  if (!audio) return;
  const run = (command: string, args: string[], env: NodeJS.ProcessEnv) => {
    execFile(command, args, { env, timeout: 4000 }, () => undefined);
  };
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    execFile("id", ["-nu", audio.uid], { timeout: 2000 }, (error, stdout) => {
      const name = String(stdout || "").trim();
      if (error || !name) return;
      run("runuser", ["-u", name, "--", "env", `XDG_RUNTIME_DIR=${audio.env.XDG_RUNTIME_DIR}`, "wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "0"], process.env);
    });
    return;
  }
  run("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", "0"], audio.env);
}
