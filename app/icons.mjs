// Renders the app icons and launch images of the Android and iOS projects from the
// Veil logo (same drawing as scripts/icons.mjs for the web app).
// Run from the repository root: CHROME_PATH=... node app/icons.mjs
import { chromium } from "playwright-core";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const BLUE = "#2f6bf6";
const PAPER = "#eef0f7";
const V = (scale) =>
  `<g transform="translate(16 16) scale(${scale}) translate(-16 -16)"><path d="M7.6 9h5l5.8 14h-5z" fill="#fff"/><path d="M24.4 9h-5l-5.8 14h5z" fill="#fff" fill-opacity=".55"/></g>`;
const svg = (body, style = "") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" style="display:block;width:100%;height:100%;${style}">${body}</svg>`;
const square = svg(`<rect width="32" height="32" fill="${BLUE}"/>${V(1)}`);
const rounded = svg(`<rect width="32" height="32" rx="7" fill="${BLUE}"/>${V(1)}`);
const round = svg(`<circle cx="16" cy="16" r="16" fill="${BLUE}"/>${V(0.86)}`);
const foreground = svg(V(0.6)); // adaptive icon: the system crops to the middle two thirds
// Launch image: the logo tile in the middle of the page colour.
const splash = (w, h) => {
  const s = Math.round(Math.min(w, h) * 0.16);
  return `<div style="width:${w}px;height:${h}px;background:${PAPER};display:flex;align-items:center;justify-content:center"><div style="width:${s}px;height:${s}px">${svg(`<rect width="32" height="32" rx="9" fill="${BLUE}"/>${V(1)}`)}</div></div>`;
};

const res = join(here, "android/app/src/main/res");
const jobs = [[join(here, "ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png"), 1024, 1024, square, false]];
for (const [density, scale] of [["mdpi", 1], ["hdpi", 1.5], ["xhdpi", 2], ["xxhdpi", 3], ["xxxhdpi", 4]]) {
  jobs.push([join(res, `mipmap-${density}/ic_launcher.png`), 48 * scale, 48 * scale, rounded, true]);
  jobs.push([join(res, `mipmap-${density}/ic_launcher_round.png`), 48 * scale, 48 * scale, round, true]);
  jobs.push([join(res, `mipmap-${density}/ic_launcher_foreground.png`), 108 * scale, 108 * scale, foreground, true]);
}
// Launch images keep whatever size the Capacitor template gave them.
const size = (file) => {
  const b = readFileSync(file);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
};
for (const dir of readdirSync(res).filter((d) => d.startsWith("drawable"))) {
  const file = join(res, dir, "splash.png");
  try {
    const [w, h] = size(file);
    jobs.push([file, w, h, splash(w, h), false]);
  } catch {}
}
const iosSplash = join(here, "ios/App/App/Assets.xcassets/Splash.imageset");
for (const f of readdirSync(iosSplash).filter((f) => f.endsWith(".png"))) jobs.push([join(iosSplash, f), 2732, 2732, splash(2732, 2732), false]);

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
for (const [path, w, h, markup, transparent] of jobs) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.setContent(`<body style="margin:0;background:transparent">${markup}</body>`);
  await page.screenshot({ path, omitBackground: transparent });
  await page.close();
}
await browser.close();
console.log(`${jobs.length} images`);
