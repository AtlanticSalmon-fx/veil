import { $t } from "./i18n/index.js";
// Read a QR code from the camera, for checking safety numbers. Uses the
// browser's BarcodeDetector where there is one (Chrome on Android and macOS),
// and jsQR (loaded only when needed) elsewhere, e.g. Safari and Firefox.
// Frames stay in the page; nothing is uploaded.

type Detector = (frame: HTMLVideoElement) => Promise<string | null>;

/** The part of BarcodeDetector used here (not in TypeScript's DOM types yet). */
interface BarcodeDetectorClass {
  new (options: { formats: string[] }): { detect(frame: HTMLVideoElement): Promise<{ rawValue: string }[]> };
  getSupportedFormats?(): Promise<string[]>;
}

async function makeDetector(): Promise<Detector> {
  const BD = (globalThis as { BarcodeDetector?: BarcodeDetectorClass }).BarcodeDetector;
  if (BD && (await BD.getSupportedFormats?.().catch((): string[] => []))?.includes("qr_code")) {
    const d = new BD({ formats: ["qr_code"] });
    return async (v) => ((await d.detect(v).catch(() => [])) as { rawValue: string }[])[0]?.rawValue ?? null;
  }
  const jsQR = (await import("jsqr")).default;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  return async (v) => {
    const w = v.videoWidth;
    const h = v.videoHeight;
    if (!w || !h) return null;
    // Scale big frames down: faster, and a QR code on a screen is large anyway.
    const s = Math.min(1, 720 / Math.max(w, h));
    canvas.width = Math.round(w * s);
    canvas.height = Math.round(h * s);
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(img.data, img.width, img.height, { inversionAttempts: "attemptBoth" })?.data ?? null;
  };
}

/**
 * Show the back camera in `video` and call onCode with every QR code text
 * seen, until the returned stop function is called.
 */
export async function startScan(video: HTMLVideoElement, onCode: (text: string) => void): Promise<() => void> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error($t("这个浏览器不能使用摄像头。可以改为逐个对比数字。"));
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
  } catch {
    throw new Error($t("没有拿到摄像头权限。可以在浏览器设置里允许，或者改为逐个对比数字。"));
  }
  video.srcObject = stream;
  video.setAttribute("playsinline", "");
  video.muted = true;
  await video.play().catch(() => {});
  const detect = await makeDetector();
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      const text = await detect(video);
      if (stopped) break;
      if (text) onCode(text);
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  void loop();
  return () => {
    stopped = true;
    stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  };
}
