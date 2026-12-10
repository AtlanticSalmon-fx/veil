// Attachments: picked, pasted or dropped onto the room, and voice messages.
// Each is encrypted in this browser before it is uploaded; the key goes to
// the group inside an MLS message.
import { ref, type ComputedRef } from "vue";
import { guard, toast } from "../session.js";
import { canRecord, voiceFileName, type Recording } from "../voice.js";
import { $t, listJoin } from "../i18n/index.js";
import type { ClientRef } from "./types.js";

/** Matches the server's default FILE_MAX_MB; the server has the final say. */
const MAX_MB = 25;

export function useAttachments(c: ClientRef, canSend: ComputedRef<boolean>, sent: () => void) {
  /** The hidden file input (template ref). */
  const picker = ref<HTMLInputElement>();
  /** Files are being dragged over the room. */
  const dragging = ref(false);

  const sendFiles = guard(async (list: File[]) => {
    if (!c.value) return;
    const tooBig = list.filter((f) => f.size > MAX_MB * 1024 * 1024);
    if (tooBig.length) throw new Error($t("{names} 超过 {max} MB，没有发送", { names: listJoin(tooBig.map((f) => f.name)), max: MAX_MB }));
    sent();
    for (const f of list) await c.value.sendFile(new Uint8Array(await f.arrayBuffer()), f.name || "image.png", f.type);
  });

  function onPick() {
    const files = [...(picker.value?.files ?? [])];
    if (picker.value) picker.value.value = "";
    if (files.length) sendFiles(files);
  }

  function onPaste(e: ClipboardEvent) {
    const files = [...(e.clipboardData?.files ?? [])];
    if (!files.length || !canSend.value) return;
    e.preventDefault();
    sendFiles(files);
  }

  function onDrop(e: DragEvent) {
    dragging.value = false;
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length && canSend.value) sendFiles(files);
  }

  // Voice messages: recorded here, then sent like any attachment (encrypted
  // and padded in this browser), with the length and a waveform in the message.
  const recording = ref(false);
  function startRecording() {
    if (!canRecord()) return toast($t("这个浏览器不支持录音"));
    recording.value = true;
  }
  function stopRecording(error?: string) {
    recording.value = false;
    if (error) toast(error);
  }
  const sendVoice = guard(async (rec: Recording) => {
    recording.value = false;
    if (!c.value) return;
    sent();
    await c.value.sendFile(rec.data, voiceFileName(rec.mime), rec.mime, { dur: rec.dur, wave: rec.wave });
  });

  return { picker, dragging, recording, onPick, onPaste, onDrop, startRecording, stopRecording, sendVoice };
}
