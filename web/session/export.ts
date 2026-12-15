// Exporting chats (see ../session.ts and src/client/export.ts): one chat or
// all of them, as a ZIP the browser saves. Everything is read from this
// device: the older messages come out of the local store (decrypted here),
// and attachments are fetched as ciphertext from the server, the same way
// the chat fetches them to show them, and decrypted here. Nothing new is
// sent to the server, and it learns nothing it does not learn when someone
// opens those attachments in the chat.
import { buildExport, exportable, renderHtml, renderIndex } from "../../src/client/export.js";
import { ZipWriter, attachmentFileName, safeFileName, ZIP_MAX_BYTES } from "../../src/client/zip.js";
import type { ChatMessage } from "../../src/client/veil.js";
import { $t, locale } from "../i18n/index.js";
import { currentLang } from "../../src/shared/i18n/index.js";
import { rooms, ui } from "./core.js";
import { dmPeer } from "./invites.js";
import { hookNameOf, nameOf, systemText } from "./people.js";
import { roomTitle } from "./views.js";

export interface ExportSize {
  rooms: number;
  messages: number;
  /** Attachments that would be fetched, and their size (bytes). */
  files: number;
  bytes: number;
  /** Disappearing messages that will be left out. */
  leftOut: number;
}

const fileMsgs = (msgs: ChatMessage[]) => msgs.filter((m) => m.kind === "file" && m.file && exportable(m));

/** Read the rooms' whole history from this device and count what an export would hold. */
export async function exportSize(ids: string[]): Promise<ExportSize> {
  const out: ExportSize = { rooms: 0, messages: 0, files: 0, bytes: 0, leftOut: 0 };
  for (const id of ids) {
    const c = rooms.get(id)?.client;
    if (!c) continue;
    await c.loadAll();
    out.rooms++;
    for (const m of c.messages) {
      if (exportable(m)) out.messages++;
      else out.leftOut++;
    }
    for (const m of fileMsgs(c.messages)) {
      out.files++;
      out.bytes += m.file!.size;
    }
  }
  return out;
}

export interface ExportProgress {
  /** Attachments done (fetched or failed), of `files`. */
  done: number;
  files: number;
}

/** What came out: the file's name, its size, and attachments that could not be fetched. */
export interface ExportResult {
  name: string;
  size: number;
  failed: number;
}

const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Build the export of `ids` (one room: its files at the top of the ZIP;
 * several: index.html and one folder per chat) and hand it to the browser
 * to save. Attachments only with `files`. Stops with an AbortError when
 * `signal` fires.
 */
export async function exportChats(ids: string[], opts: { files: boolean; signal?: AbortSignal; onProgress?: (p: ExportProgress) => void }): Promise<ExportResult> {
  const now = new Date();
  const me = { id: ui.me!.name, name: ui.displayName || ui.me!.name };
  const lang = currentLang();
  const loc = locale();
  const list = ids.map((id) => rooms.get(id)).filter((r) => !!r);
  const single = list.length === 1;
  const zip = new ZipWriter();
  const size = await exportSize(list.map((r) => r.id));
  const progress: ExportProgress = { done: 0, files: opts.files ? size.files : 0 };
  opts.onProgress?.(progress);
  if (opts.files && size.bytes > ZIP_MAX_BYTES) throw new Error($t("附件加起来超过 4 GB，一次导出放不下。请不带附件导出，或者一个聊天一个聊天地导出。"));
  const stop = () => {
    if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError");
  };

  const index: { name: string; type: "group" | "direct"; count: number; path: string }[] = [];
  const folders = new Set<string>();
  let failed = 0;
  for (const r of list) {
    stop();
    const c = r.client;
    const title = roomTitle(r);
    let dir = "";
    if (!single) {
      let f = safeFileName(title, "chat", 60);
      if (folders.has(f.toLowerCase())) f = `${f} ${r.id.slice(0, 6)}`;
      folders.add(f.toLowerCase());
      dir = `chats/${f}/`;
    }
    const files = new Map<string, { path?: string; missing?: "skipped" | "failed" }>();
    for (const m of fileMsgs(c.messages)) {
      if (!opts.files) {
        files.set(m.id, { missing: "skipped" });
        continue;
      }
      stop();
      try {
        const bytes = await c.fetchFile(m.file!);
        stop();
        const name = zip.add(`${dir}files/${attachmentFileName(m.file!.name)}`, bytes, new Date(m.ts));
        files.set(m.id, { path: name.slice(dir.length) });
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        console.warn("export: attachment", m.id, e);
        files.set(m.id, { missing: "failed" });
        failed++;
      }
      progress.done++;
      opts.onProgress?.({ ...progress });
    }
    const x = buildExport({
      id: r.id,
      name: title,
      direct: !!dmPeer(r),
      me,
      messages: c.messages,
      nameOf: (u) => nameOf(c, u),
      systemText: (t) => systemText(c, t),
      hookName: (id) => hookNameOf(c, id),
      files,
      now,
    });
    zip.addText(`${dir}messages.json`, JSON.stringify(x, null, 2), now);
    zip.addText(`${dir}messages.html`, renderHtml(x, { lang, locale: loc, ...(single ? {} : { back: "../../index.html" }) }), now);
    index.push({ name: title, type: x.chat.type, count: x.messages.length, path: `${dir}messages.html` });
  }
  if (!single) zip.addText("index.html", renderIndex(index, { lang, locale: loc, exportedAt: now, who: me.name }), now);
  stop();

  const blob = new Blob(zip.finish() as Uint8Array<ArrayBuffer>[], { type: "application/zip" });
  const name = single ? `Veil-${safeFileName(index[0].name, "chat", 40)}-${day(now)}.zip` : `Veil-${day(now)}.zip`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { name, size: blob.size, failed };
}
