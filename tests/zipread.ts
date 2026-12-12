// Reads back the ZIP files that src/client/zip.ts writes (stored entries
// only), checking every CRC. For tests/export.ts and export-ui.ts.
import { crc32 } from "../src/client/zip.ts";

/** Read a ZIP back (stored entries only, as ZipWriter writes them). */
export function readZip(buf: Uint8Array): Map<string, Uint8Array> {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let end = buf.length - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("no end record");
  const n = v.getUint16(end + 10, true);
  let p = v.getUint32(end + 16, true);
  const out = new Map<string, Uint8Array>();
  const td = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < n; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("bad central header");
    const flags = v.getUint16(p + 8, true);
    const crc = v.getUint32(p + 16, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extra = v.getUint16(p + 30, true);
    const comment = v.getUint16(p + 32, true);
    const off = v.getUint32(p + 42, true);
    const name = td.decode(buf.subarray(p + 46, p + 46 + nameLen));
    if (!(flags & 0x800)) throw new Error("name not flagged UTF-8");
    if (v.getUint32(off, true) !== 0x04034b50) throw new Error("bad local header");
    const lname = v.getUint16(off + 26, true);
    const lextra = v.getUint16(off + 28, true);
    const data = buf.subarray(off + 30 + lname + lextra, off + 30 + lname + lextra + size);
    if (crc32(data) !== crc) throw new Error(`crc mismatch: ${name}`);
    out.set(name, data);
    p += 46 + nameLen + extra + comment;
  }
  return out;
}
