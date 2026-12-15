// A small ZIP writer for chat exports (export.ts): files are stored as they
// are, without compression (attachments are mostly compressed already, and
// it keeps this short and fast). Names are UTF-8 (flag bit 11), so Chinese
// file names come out right in every common unzip tool.
//
// The archive is built in memory as a list of parts for a Blob; the browser
// may keep a large Blob on disk. Classic ZIP only (no ZIP64): one archive
// stays under 4 GB and 65535 entries, which zipLimitOk() checks first.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Largest archive this writer makes (bytes), and most entries. */
export const ZIP_MAX_BYTES = 0xffffffff - 1024 * 1024;
export const ZIP_MAX_ENTRIES = 0xffff;

/** MS-DOS date and time (local clock, 2-second steps; 1980 at the earliest). */
function dosTime(d: Date): { time: number; date: number } {
  const y = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const enc = new TextEncoder();

export class ZipWriter {
  private parts: Uint8Array[] = [];
  private central: Uint8Array[] = [];
  private offset = 0;
  private count = 0;
  private names = new Set<string>();

  /**
   * Add a file. `name` is a path with "/" between folders; a name already
   * used gets " (2)", " (3)" before its extension. Returns the name used.
   */
  add(name: string, data: Uint8Array, when = new Date()): string {
    name = this.unique(name);
    if (this.count + 1 > ZIP_MAX_ENTRIES || this.offset + data.length + 1024 > ZIP_MAX_BYTES) throw new Error("zip too large");
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const { time, date } = dosTime(when);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // made by
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, this.offset, true);
    cd.set(nameBytes, 46);

    this.parts.push(local, data);
    this.central.push(cd);
    this.offset += local.length + data.length;
    this.count++;
    return name;
  }

  addText(name: string, text: string, when?: Date): string {
    return this.add(name, enc.encode(text), when);
  }

  /** Bytes written so far (without the closing directory). */
  get size(): number {
    return this.offset;
  }

  private unique(name: string): string {
    if (!this.names.has(name.toLowerCase())) {
      this.names.add(name.toLowerCase());
      return name;
    }
    const slash = name.lastIndexOf("/");
    const dot = name.lastIndexOf(".");
    const cut = dot > slash + 1 ? dot : name.length;
    for (let i = 2; ; i++) {
      const n = `${name.slice(0, cut)} (${i})${name.slice(cut)}`;
      if (!this.names.has(n.toLowerCase())) {
        this.names.add(n.toLowerCase());
        return n;
      }
    }
  }

  /** The archive's parts, in order (for `new Blob(parts)`). */
  finish(): Uint8Array[] {
    const cdSize = this.central.reduce((n, c) => n + c.length, 0);
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, this.count, true);
    ev.setUint16(10, this.count, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, this.offset, true);
    return [...this.parts, ...this.central, end];
  }
}

/**
 * A name that works as one file or folder name on Windows, macOS and Linux:
 * no path separators, reserved characters or control characters, no
 * trailing dot or space, not a reserved Windows name, at most `max` chars.
 */
/**
 * Types a browser runs as a page (or scripts the system runs) when the file
 * is opened from the export folder. An attachment's name comes from whoever
 * sent it: these get ".txt" added, so opening one shows its text.
 */
const ACTIVE = /\.(html?|xhtml|xht|shtml|svgz?|xml|xsl|xslt|mht|mhtml|hta|js|mjs|jse|vbs|vbe|wsf|wsh|ps1|bat|cmd|com|scr|lnk|url|desktop|command|webloc)$/i;

/** safeFileName() for a sent attachment: also made inert (see ACTIVE). */
export function attachmentFileName(name: string): string {
  const s = safeFileName(name, "file");
  return ACTIVE.test(s) ? `${s}.txt` : s;
}

export function safeFileName(name: string, fallback = "file", max = 80): string {
  let s = name
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .trim();
  s = [...s].slice(0, max).join("").replace(/[. ]+$/, "");
  if (!s || /^\.+$/.test(s)) s = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = "_" + s;
  return s;
}
