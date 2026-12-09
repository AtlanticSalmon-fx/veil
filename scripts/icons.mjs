// Renders the app icons (web/public/icons/*.png) from the logo.
// Run: CHROME_PATH=... node scripts/icons.mjs
import { chromium } from "playwright-core";

const GREEN = "#1f6352";
const V = (scale, opaque) =>
  `<g transform="translate(16 16) scale(${scale}) translate(-16 -16)"><path d="M7.6 9h5l5.8 14h-5z" fill="#fff"/><path d="M24.4 9h-5l-5.8 14h5z" fill="#fff" fill-opacity="${opaque ? 1 : 0.55}"/></g>`;
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="100%" height="100%">${body}</svg>`;
const full = (scale) => svg(`<rect width="32" height="32" fill="${GREEN}"/>${V(scale)}`);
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
await browser.close();
