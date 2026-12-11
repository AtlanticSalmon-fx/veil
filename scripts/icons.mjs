// Renders the app icons (web/public/icons/*.png) and the iPhone startup
// images (web/public/splash/*.png) from the logo.
// Run: CHROME_PATH=... node scripts/icons.mjs
import { chromium } from "playwright-core";

const BLUE = "#2f6bf6";
const V = (scale, opaque) =>
  `<g transform="translate(16 16) scale(${scale}) translate(-16 -16)"><path d="M7.6 9h5l5.8 14h-5z" fill="#fff"/><path d="M24.4 9h-5l-5.8 14h5z" fill="#fff" fill-opacity="${opaque ? 1 : 0.55}"/></g>`;
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="100%" height="100%">${body}</svg>`;
const full = (scale) => svg(`<rect width="32" height="32" fill="${BLUE}"/>${V(scale)}`);
const icons = [
  ["icon-192.png", 192, full(1), false],
  ["icon-512.png", 512, full(1), false],
  ["apple-touch-icon.png", 180, full(1), false],
  ["maskable-512.png", 512, full(0.72), false], // inside the safe zone
  ["badge-96.png", 96, svg(V(1.5, true)), true], // status bar: white on transparent
];

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
for (const [name, size, markup, transparent] of icons) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<body style="margin:0;background:transparent">${markup}</body>`);
  await page.screenshot({ path: `web/public/icons/${name}`, omitBackground: transparent });
  await page.close();
}

// Startup images for the iPhone home-screen app: iOS shows one while the app
// opens (without, a blank white screen). One per screen size, light and dark,
// the background of the app (web/styles.css --bg) with the logo in the middle.
// web/index.html links them; keep the two lists the same (tests/pwa.ts checks).
// [CSS width, CSS height, pixel ratio]
const SPLASH = [
  [320, 568, 2], // SE (1st)
  [375, 667, 2], // SE (2nd, 3rd), 8
  [414, 736, 3], // 8 Plus
  [375, 812, 3], // X, XS, 11 Pro, 12/13 mini
  [414, 896, 2], // XR, 11
  [414, 896, 3], // XS Max, 11 Pro Max
  [390, 844, 3], // 12, 13, 14, 16e
  [428, 926, 3], // 12/13 Pro Max, 14 Plus
  [393, 852, 3], // 14 Pro, 15, 16
  [430, 932, 3], // 14 Pro Max, 15 Plus, 16 Plus
  [402, 874, 3], // 16 Pro, 17, 17 Pro
  [420, 912, 3], // Air
  [440, 956, 3], // 16 Pro Max, 17 Pro Max
];
const logo = (px) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${px}" height="${px}"><rect width="32" height="32" rx="9" fill="${BLUE}"/><path d="M7.6 9h5l5.8 14h-5z" fill="#fff"/><path d="M24.4 9h-5l-5.8 14h5z" fill="#fff" fill-opacity=".55"/></svg>`;
for (const [w, h, r] of SPLASH) {
  for (const [theme, bg] of [["light", "#eef0f7"], ["dark", "#0b0d18"]]) {
    const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: r });
    await page.setContent(`<body style="margin:0;height:100vh;display:grid;place-items:center;background:${bg}">${logo(72)}</body>`);
    await page.screenshot({ path: `web/public/splash/${w}x${h}@${r}-${theme}.png` });
    await page.close();
  }
}
await browser.close();
