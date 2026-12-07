import { chromium } from "playwright";

const base = (process.env.V380_E2E_URL || "http://127.0.0.1:8787").replace(/\/$/, "");

const iphone16 = {
  viewport: { width: 393, height: 852 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
};

async function getJson(path) {
  const response = await fetch(base + path);
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response.json();
}

async function pickClips() {
  const days = await getJson("/api/days?kind=videos&outDir=recordings");
  const list = (days.days || []).filter(Boolean).sort();
  if (!list.length) throw new Error("No video days");
  const chosen = [...new Set([list[0], list[list.length - 1]])];
  const clips = [];
  for (const day of chosen) {
    const body = await getJson("/api/clips?outDir=recordings&day=" + day);
    const playable = (body.clips || []).filter((item) => item && !item.removed && Number(item.bytes) > 80_000);
    if (!playable.length) continue;
    const oldestDay = day === list[0];
    clips.push(oldestDay ? playable[playable.length - 1] : playable[0]);
  }
  if (!clips.length) throw new Error("No playable clips");
  return clips;
}

async function sample(page) {
  return page.evaluate(() => {
    const player = document.querySelector("#player");
    const canvases = [...document.querySelectorAll("#clip-canvas, #clip-split canvas")].filter((canvas) => !canvas.hidden && canvas.offsetParent !== null);
    const samples = canvases.map((canvas) => {
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx || !canvas.width || !canvas.height) return 0;
      const data = ctx.getImageData(0, 0, Math.min(canvas.width, 80), Math.min(canvas.height, 80)).data;
      let nonBlack = 0;
      for (let i = 0; i < data.length; i += 16) {
        if (data[i] > 18 || data[i + 1] > 18 || data[i + 2] > 18) nonBlack += 1;
      }
      return nonBlack;
    });
    const note = document.querySelector("#play-note");
    return {
      videoWidth: player?.videoWidth || 0,
      readyState: player?.readyState || 0,
      currentTime: player?.currentTime || 0,
      paused: Boolean(player?.paused),
      note: note && !note.hidden ? note.textContent : "",
      nonBlack: samples.reduce((sum, value) => sum + value, 0),
    };
  });
}

async function openClip(page, clip) {
  const day = String(clip.file).slice(0, 10);
  const url = `${base}/?view=videos&day=${encodeURIComponent(day)}&file=${encodeURIComponent(clip.file)}`;
  const started = Date.now();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#player", { timeout: 20000 });
  let last = null;
  while (Date.now() - started < 20000) {
    last = await sample(page);
    if (last.videoWidth > 0 && last.readyState >= 2 && (last.nonBlack > 8 || last.currentTime > 0.05)) {
      return { file: clip.file, ms: Date.now() - started, ...last };
    }
    await page.waitForTimeout(200);
  }
  throw new Error(`${clip.file} did not start: ${JSON.stringify(last)}`);
}

async function main() {
  const clips = await pickClips();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ ...iphone16, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const results = [];
  for (const clip of clips) {
    const result = await openClip(page, clip);
    results.push(result);
    console.log("open", result.file, result.ms + "ms", "video", result.videoWidth, "t", result.currentTime.toFixed(2));
  }
  await browser.close();
  const slow = results.filter((item) => item.ms > 4000);
  if (slow.length) {
    throw new Error("Slow open: " + slow.map((item) => `${item.file} ${item.ms}ms`).join(", "));
  }
  console.log("e2e-clip-preview OK", results.map((item) => `${item.file} ${item.ms}ms`).join(" | "));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
