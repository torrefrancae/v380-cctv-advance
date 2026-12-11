import { chromium } from "playwright";

const base = (process.env.V380_E2E_URL || "").replace(/\/$/, "");

function clockSeconds(text) {
  const match = String(text || "").match(/(\d+):(\d+)/);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}

async function getJson(path) {
  const response = await fetch(base + path);
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response.json();
}

async function pickClip() {
  const days = await getJson("/api/days?kind=videos&outDir=recordings");
  const list = (days.days || []).filter(Boolean).sort().reverse();
  for (const day of list) {
    const body = await getJson("/api/clips?outDir=recordings&day=" + day);
    const playable = (body.clips || []).filter((item) => item && !item.removed && Number(item.seconds) >= 8 && Number(item.bytes) > 80_000);
    if (playable.length) return playable[0];
  }
  throw new Error("No playable clip");
}

async function main() {
  if (!base) throw new Error("Set V380_E2E_URL");
  const clip = await pickClip();
  const day = String(clip.file).slice(0, 10);
  const browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  page.setDefaultTimeout(30000);
  const plays = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/play")) plays.push(new URL(request.url()).searchParams.get("start") || "0");
  });
  await page.goto(`${base}/?view=videos&day=${encodeURIComponent(day)}&file=${encodeURIComponent(clip.file)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#player");
  await page.waitForFunction((seconds) => {
    const label = document.querySelector("#clip-time");
    const parts = (label?.textContent || "").split("/");
    const match = parts.length > 1 ? parts[1].match(/(\d+):(\d+)/) : null;
    const shown = match ? Number(match[1]) * 60 + Number(match[2]) : 0;
    return shown >= seconds;
  }, Math.min(8, Number(clip.seconds) || 8));

  const chart = page.locator("#clip-motion");
  const box = await chart.boundingBox();
  if (!box) throw new Error("motion timeline is not on screen");
  const duration = clockSeconds((await page.locator("#clip-time").innerText()).split("/")[1] || "");
  const fraction = Math.min(0.85, 4 / Math.max(duration, 8));
  await page.mouse.click(box.x + box.width * fraction, box.y + box.height / 2);
  await page.waitForFunction(() => {
    const label = document.querySelector("#clip-time");
    const match = (label?.textContent || "").match(/(\d+):(\d+)/);
    return match && Number(match[1]) * 60 + Number(match[2]) >= 2;
  });
  const afterClick = clockSeconds(await page.locator("#clip-time").innerText());
  if (afterClick < 2) throw new Error(`timeline click stayed at ${afterClick}s`);

  await page.keyboard.press("ArrowRight");
  await page.waitForFunction((before) => {
    const label = document.querySelector("#clip-time");
    const match = (label?.textContent || "").match(/(\d+):(\d+)/);
    const seconds = match ? Number(match[1]) * 60 + Number(match[2]) : 0;
    return seconds >= before + 1;
  }, afterClick);

  await page.keyboard.press("Escape");
  await page.waitForFunction(() => {
    const overlay = document.querySelector("#overlay");
    return overlay && overlay.hidden;
  });
  if (await page.locator("#player").count()) throw new Error("Escape left the video on screen");
  await browser.close();
  console.log("e2e-clip-controls OK", clip.file, "click", afterClick + "s", "seeks", plays.join(","));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
