import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const base = process.env.V380_E2E_URL || "http://et-debian.local:8787";
const stamp = "055958";
const pass = process.env.SSH_PASSWORD || "";
const host = process.env.SSH_HOST || "et-debian.local";
const user = process.env.SSH_USER || "et";

function run(command, input) {
  const result = spawnSync("bash", ["-lc", command], {
    encoding: "utf8",
    input,
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(`${(result.stdout || "").trim()}\n${(result.stderr || "").trim()}`.trim() || "command failed");
  }
  return (result.stdout || "").trim();
}

function remoteScript(script) {
  const body = `#!/bin/bash\nset -euo pipefail\n${script}\n`;
  run(
    `sshpass -p ${JSON.stringify(pass)} ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no ${user}@${host} "cat > /tmp/v380-e2e.sh"`,
    body,
  );
  return run(
    `sshpass -p ${JSON.stringify(pass)} ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no ${user}@${host} "printf '%s\\n' ${JSON.stringify(pass)} | sudo -S bash /tmp/v380-e2e.sh"`,
  );
}

async function main() {
  const prepared = remoteScript(`
src=$(find /home/et-startup/v380/recordings -type f -name '*.mp4' ! -path '*/.screens/*' -print -quit)
test -n "$src"
day=$(basename "$(dirname "$src")")
mkdir -p "/home/et-startup/v380/recordings/$day"
cp "$src" "/home/et-startup/v380/recordings/$day/${stamp}.mp4"
printf '%s' '{"origin":"live","comment":"e2e"}' > "/home/et-startup/v380/recordings/$day/${stamp}.origin.json"
chown et-startup:et-startup "/home/et-startup/v380/recordings/$day/${stamp}.mp4" "/home/et-startup/v380/recordings/$day/${stamp}.origin.json"
echo "$day"
`);
  const day = prepared.split("\n").pop().trim();
  const file = `${day}/${stamp}.mp4`;
  console.log("fixture", file);

  const before = await fetch(`${base}/api/clips?outDir=recordings`).then((r) => r.json());
  if (!before.clips?.some((clip) => clip.file === file && !clip.removed)) {
    throw new Error(`fixture missing from /api/clips: ${file}`);
  }

  const api = await fetch(`${base}/api/clip/delete?` + new URLSearchParams({ file, outDir: "recordings" }), { method: "POST" });
  const apiBody = await api.json();
  if (!api.ok) throw new Error(`API delete failed: ${JSON.stringify(apiBody)}`);
  let exists = remoteScript(`if [ -f /home/et-startup/v380/recordings/${day}/${stamp}.mp4 ]; then echo yes; else echo no; fi`);
  if (exists.split("\n").pop() !== "no") throw new Error("API delete left the file on disk");
  console.log("api-delete OK");

  remoteScript(`
src=$(find /home/et-startup/v380/recordings -type f -name '*.mp4' ! -path '*/.screens/*' -print -quit)
cp "$src" "/home/et-startup/v380/recordings/${day}/${stamp}.mp4"
printf '%s' '{"origin":"live","comment":"e2e"}' > "/home/et-startup/v380/recordings/${day}/${stamp}.origin.json"
python3 - <<'PY'
import json, pathlib
p = pathlib.Path("/home/et-startup/v380/runtime/removed.json")
if p.exists():
  data = json.loads(p.read_text() or "[]")
  data = [item for item in data if item.get("file") != "${file}"]
  p.write_text(json.dumps(data))
PY
chown et-startup:et-startup "/home/et-startup/v380/recordings/${day}/${stamp}.mp4" "/home/et-startup/v380/recordings/${day}/${stamp}.origin.json" /home/et-startup/v380/runtime/removed.json
`);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(25000);
  await page.goto(`${base}/?view=files&browse=icons`, { waitUntil: "networkidle" });
  await page.waitForSelector("#explorer.icons .file");

  const dayButton = page.locator(".day-head", { hasText: day });
  if (await dayButton.count()) {
    await dayButton.first().click();
    await page.waitForTimeout(400);
  }

  const tile = page.locator(`#explorer .file[data-file="${file}"]`);
  await tile.waitFor({ state: "visible" });
  await tile.locator('button[aria-label="Delete"]').click();
  await page.waitForSelector(".delete-ask");
  await page.locator(".delete-ask button", { hasText: "Delete" }).click();
  await page.waitForFunction(() => {
    const note = document.querySelector("#note");
    return Boolean(note && /Deleted/i.test(note.textContent || ""));
  });

  await page.waitForTimeout(800);
  const activeTiles = await page.locator(`#explorer .file[data-file="${file}"]:not(.removed)`).count();
  if (activeTiles !== 0) throw new Error("UI still shows an active tile after delete");

  const after = await fetch(`${base}/api/clips?outDir=recordings`).then((r) => r.json());
  const row = after.clips?.find((clip) => clip.file === file);
  if (row && !row.removed) throw new Error("API still lists the clip as present");

  exists = remoteScript(`if [ -f /home/et-startup/v380/recordings/${day}/${stamp}.mp4 ]; then echo yes; else echo no; fi`);
  if (exists.split("\n").pop() !== "no") throw new Error("file still on disk after UI delete");

  const blocked = remoteScript(`python3 - <<PY
import json
data=json.load(open("/home/et-startup/v380/runtime/removed.json"))
print(any(item.get("file")=="${file}" and item.get("manual") for item in data))
PY`);
  if (blocked.split("\n").pop() !== "True") throw new Error("manual delete was not remembered");

  await browser.close();
  console.log("e2e-delete OK", file);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
