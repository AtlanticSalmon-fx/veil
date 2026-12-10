// Voice messages: recording from the microphone, and making sure only one
// plays at a time. The recording never leaves this browser unencrypted: the
// caller hands the bytes to VeilClient.sendFile like any attachment.
import { baseMime, encodeWave, VOICE_MAX_MS } from "../src/client/files.js";
import { $t } from "./i18n/index.js";

let current: (() => void) | undefined;
/** Stop whatever voice message is playing; `stop` is how to stop the new one. */
export function claimPlayback(stop: () => void) {
  if (current && current !== stop) current();
  current = stop;
}
export function releasePlayback(stop: () => void) {
  if (current === stop) current = undefined;
}

export interface Recording {
  data: Uint8Array;
  mime: string;
  /** Milliseconds. */
  dur: number;
  wave: string;
}

// Opus where the browser can record it (small, made for speech); Safari
// records AAC in MP4. Both play in current Chrome, Firefox and Safari.
const TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"];

export const canRecord = () => typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

export function micError(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return $t("没有麦克风权限：在浏览器的网站设置里允许 Veil 使用麦克风后再试");
  if (name === "NotFoundError" || name === "OverconstrainedError") return $t("没有找到麦克风");
  if (name === "NotReadableError") return $t("麦克风被别的程序占用了");
  return $t("录音失败：{message}", { message: e instanceof Error ? e.message : String(e) });
}

/**
 * One recording in progress. `onLevel` gets the loudness (0..1) about 20
 * times a second for the live meter; `onLimit` fires when the longest
 * allowed length is reached (the recording has stopped; call finish()).
 */
export class Recorder {
  private chunks: Blob[] = [];
  private levels: number[] = [];
  private started = 0;
  private elapsed = 0;
  private timer?: ReturnType<typeof setInterval>;
  private ctx?: AudioContext;
  private done?: Promise<void>;

  private constructor(private stream: MediaStream, private rec: MediaRecorder, private onLevel: (v: number) => void, private onLimit: () => void) {}

  static async start(onLevel: (v: number) => void, onLimit: () => void): Promise<Recorder> {
    if (!canRecord()) throw new Error($t("这个浏览器不支持录音"));
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    try {
      const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
      // Speech does not need more; it also keeps a minute around 180 KB.
      const rec = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 24_000 });
      const r = new Recorder(stream, rec, onLevel, onLimit);
      r.begin();
      return r;
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      throw e;
    }
  }

  private begin() {
    this.rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.done = new Promise((resolve) => (this.rec.onstop = () => resolve()));
    this.rec.start();
    this.started = performance.now();

    let data: Uint8Array<ArrayBuffer> | undefined;
    let analyser: AnalyserNode | undefined;
    try {
      this.ctx = new AudioContext();
      analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      this.ctx.createMediaStreamSource(this.stream).connect(analyser);
      data = new Uint8Array(analyser.fftSize);
    } catch {
      // No meter then; the recording itself does not need it.
    }
    this.timer = setInterval(() => {
      let level = 0;
      if (analyser && data) {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += ((v - 128) / 128) ** 2;
        level = Math.min(1, Math.sqrt(sum / data.length) * 3);
      }
      this.levels.push(level);
      this.onLevel(level);
      if (this.ms >= VOICE_MAX_MS) {
        this.halt();
        this.onLimit();
      }
    }, 50);
  }

  /** How long it has been recording. */
  get ms(): number {
    return this.elapsed || Math.round(performance.now() - this.started);
  }

  private halt() {
    if (this.elapsed) return;
    this.elapsed = Math.max(1, Math.round(performance.now() - this.started));
    clearInterval(this.timer);
    if (this.rec.state !== "inactive") this.rec.stop();
    // Releases the microphone (and the browser's recording indicator).
    this.stream.getTracks().forEach((t) => t.stop());
    this.ctx?.close().catch(() => {});
  }

  /** Stop and hand back what was recorded. */
  async finish(): Promise<Recording> {
    this.halt();
    await this.done;
    const mime = baseMime(this.rec.mimeType || this.chunks[0]?.type || "audio/webm");
    const data = new Uint8Array(await new Blob(this.chunks).arrayBuffer());
    this.chunks = [];
    return { data, mime, dur: this.elapsed, wave: encodeWave(this.levels) };
  }

  /** Stop and throw the recording away. */
  cancel() {
    this.halt();
    this.chunks = [];
  }
}

export const voiceFileName = (mime: string) => `${$t("语音消息")}.${mime === "audio/mp4" ? "m4a" : mime === "audio/ogg" ? "ogg" : "webm"}`;
