// Makes docs/demo.gif from the demo's own event log. Not part of the tests: it needs Playwright
// (with Chromium) and ffmpeg on the machine that runs it.
//
//   node examples/demo.ts --json > /tmp/demo.json
//   node docs/record/record.cjs /tmp/demo.json docs/demo.gif
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const FPS = 10;
// The film: stretches of the demo's clock, each played at a speed, then held for a while so
// there's time to read. The quiet seconds between the scenes are cut.
const CUTS = [
  { from: 0, to: 9.0, speed: 1.3, hold: 2.5 },
  { from: 14.6, to: 15.4, speed: 1, hold: 4 },
  { from: 23.6, to: 26.9, speed: 1.2, hold: 4.5 },
];

(async () => {
  const [eventsPath, out] = process.argv.slice(2);
  if (!eventsPath || !out) throw new Error("usage: node docs/record/record.cjs <events.json> <out.gif>");
  const events = JSON.parse(readFileSync(eventsPath, "utf8"));
  const moments = [];
  for (const cut of CUTS) {
    for (let t = cut.from; t < cut.to; t += cut.speed / FPS) moments.push(t);
    for (let i = 0; i < cut.hold * FPS; i++) moments.push(cut.to);
  }

  const frames = mkdtempSync(path.join(tmpdir(), "kesto-demo-"));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 920, height: 560 }, deviceScaleFactor: 1 });
  await page.goto(`file://${path.join(__dirname, "player.html")}`);
  for (const [i, t] of moments.entries()) {
    await page.evaluate(([e, at]) => globalThis.renderAt(e, at), [events, t]);
    await page.screenshot({ path: path.join(frames, `${String(i).padStart(4, "0")}.png`) });
  }
  await browser.close();

  const filter =
    "split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
  execFileSync("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-framerate",
    String(FPS),
    "-i",
    path.join(frames, "%04d.png"),
    "-vf",
    filter,
    out,
  ]);
  rmSync(frames, { recursive: true });
  console.log(`${out}: ${moments.length} frames, ${(moments.length / FPS).toFixed(1)} s`);
})();
