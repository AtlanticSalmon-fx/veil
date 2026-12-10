// Turning whatever picture the person picked into an avatar: a square cut
// out of it, shrunk to AVATAR_PX, re-encoded. Re-encoding through a canvas
// also drops everything else the file carried (EXIF: camera, GPS position).
import { AVATAR_MAX_BYTES, AVATAR_PX } from "../src/shared/avatar.js";
import { $t } from "./i18n/index.js";

export interface Crop {
  /** Centre of the cut-out square, in picture pixels. */
  cx: number;
  cy: number;
  /** 1 = the largest square that fits; more = closer in. */
  zoom: number;
}
export const MAX_ZOOM = 5;

export type Picture = ImageBitmap | HTMLImageElement;

/** Decode a picked file (rotated as its EXIF says). Throws if the browser cannot show it. */
export async function loadPicture(file: Blob): Promise<Picture> {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } catch {
      throw new Error($t("这张图片打不开，换一张 JPEG 或 PNG 试试"));
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

/** The square of the picture a crop shows: (x, y, side), kept inside the picture. */
export function cropRect(pic: { width: number; height: number }, c: Crop): { x: number; y: number; side: number } {
  const side = Math.min(pic.width, pic.height) / Math.min(Math.max(c.zoom, 1), MAX_ZOOM);
  const x = Math.min(Math.max(c.cx - side / 2, 0), pic.width - side);
  const y = Math.min(Math.max(c.cy - side / 2, 0), pic.height - side);
  return { x, y, side };
}

export function drawCrop(canvas: HTMLCanvasElement, pic: Picture, c: Crop) {
  const g = canvas.getContext("2d")!;
  const r = cropRect(pic, c);
  g.imageSmoothingQuality = "high";
  // Transparent pictures get a white ground (JPEG has no transparency).
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(pic, r.x, r.y, r.side, r.side, 0, 0, canvas.width, canvas.height);
}

const blobOf = (canvas: HTMLCanvasElement, type: string, q: number) => new Promise<Blob | null>((res) => canvas.toBlob(res, type, q));

/** The cropped picture as AVATAR_PX square WebP (JPEG where the browser cannot write WebP), small enough to send. */
export async function renderAvatar(pic: Picture, c: Crop): Promise<{ bytes: Uint8Array; mime: string }> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = AVATAR_PX;
  drawCrop(canvas, pic, c);
  for (const type of ["image/webp", "image/jpeg"]) {
    for (const q of [0.86, 0.75, 0.6, 0.45]) {
      const blob = await blobOf(canvas, type, q);
      // A browser that cannot write this type hands back a PNG instead.
      if (!blob || blob.type !== type) break;
      if (blob.size <= AVATAR_MAX_BYTES) return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: type };
    }
  }
  throw new Error($t("这张图片处理不了，换一张试试"));
}
