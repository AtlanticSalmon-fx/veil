#!/usr/bin/env node
// Takes the signature off an APK, so that it can be compared with an unsigned build.
//
// An APK signed with scheme v2/v3 (Veil's: minSdk 26, so no v1 JAR signature) is the
// unsigned APK with one extra block, the "APK Signing Block", put between the last file
// and the central directory; the end-of-central-directory record then points past it.
// apksigner also puts zero bytes before the block so that it starts on a 4096-byte page.
// Removing the zeros and the block and putting the pointer back gives the unsigned APK,
// byte for byte, if the signer changed nothing else (app.yml signs with
// --alignment-preserved and checks this on every release).
//
//   node apk-unsign.mjs <signed.apk> <out.apk>
//   node apk-unsign.mjs --diff <a.apk> <b.apk>     what differs, file by file
//
// No dependencies, so it also runs outside the build image (tests/reproducible.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const MAGIC = Buffer.from("APK Sig Block 42", "latin1");

/** Where the end-of-central-directory record starts. */
function findEocd(buf) {
  // 22 bytes, then a comment of at most 65535 bytes.
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG && i + 22 + buf.readUInt16LE(i + 20) === buf.length) return i;
  }
  throw new Error("not a zip file (no end-of-central-directory record)");
}

/** The APK without its signing block; the same buffer if it has none. */
export function unsign(buf) {
  const eocd = findEocd(buf);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff) throw new Error("zip64 is not supported");
  if (cdOffset < 32 || !buf.subarray(cdOffset - 16, cdOffset).equals(MAGIC)) return { apk: buf, signed: false };
  // Block: size (u64, counts everything after this field), pairs, size again, magic.
  const sizeAfter = Number(buf.readBigUInt64LE(cdOffset - 24));
  const start = cdOffset - sizeAfter - 8;
  if (start < 0 || Number(buf.readBigUInt64LE(start)) !== sizeAfter) throw new Error("damaged APK Signing Block");
  // The padding: only zeros, from the end of the last file's data to the block.
  const end = Math.max(...entries(buf).map(dataEnd));
  if (end > start || buf.subarray(end, start).some((b) => b !== 0)) throw new Error("unexpected bytes before the APK Signing Block");
  const out = Buffer.concat([buf.subarray(0, end), buf.subarray(cdOffset)]);
  out.writeUInt32LE(end, eocd - (cdOffset - end) + 16);
  return { apk: out, signed: true };
}

/** Where a file's record ends: local header, data, and the data descriptor if it has one. */
function dataEnd(e) {
  return e.offset + e.localLen + e.compressed + e.descriptor;
}

/** The files in a zip, in central-directory order, with what identifies their contents. */
export function entries(buf) {
  const eocd = findEocd(buf);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const list = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== CD_SIG) throw new Error("damaged central directory");
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const compressed = buf.readUInt32LE(p + 20);
    const localLen = 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(local, local + localLen + compressed);
    // Flag bit 3: sizes follow the data, optionally after a signature.
    let descriptor = 0;
    if (buf.readUInt16LE(p + 8) & 8) descriptor = buf.readUInt32LE(local + localLen + compressed) === 0x08074b50 ? 16 : 12;
    list.push({
      name,
      localLen,
      compressed,
      descriptor,
      method: buf.readUInt16LE(p + 10),
      crc: buf.readUInt32LE(p + 16),
      size: buf.readUInt32LE(p + 24),
      offset: local,
      sha256: createHash("sha256").update(raw).digest("hex"),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return list;
}

/** Human-readable differences between two zips (empty when they are the same). */
export function diff(a, b) {
  const lines = [];
  const ea = entries(a);
  const eb = entries(b);
  const mb = new Map(eb.map((e) => [e.name, e]));
  const ma = new Map(ea.map((e) => [e.name, e]));
  for (const e of ea) {
    const o = mb.get(e.name);
    if (!o) lines.push(`only in the first: ${e.name}`);
    else if (e.crc !== o.crc || e.size !== o.size) lines.push(`contents differ: ${e.name} (${e.size} / ${o.size} bytes)`);
    else if (e.method !== o.method) lines.push(`compression differs: ${e.name}`);
    else if (e.sha256 !== o.sha256) lines.push(`same contents, different zip entry (header, alignment or compressed bytes): ${e.name}`);
  }
  for (const e of eb) if (!ma.has(e.name)) lines.push(`only in the second: ${e.name}`);
  if (!lines.length && ea.map((e) => e.name).join("\n") !== eb.map((e) => e.name).join("\n")) lines.push("same files, in a different order");
  if (!lines.length && !a.equals(b)) {
    lines.push("every file is the same; the zip structure around them differs");
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    const where = (buf) => {
      const eocd = findEocd(buf);
      const cd = buf.readUInt32LE(eocd + 16);
      if (i >= eocd) return `end-of-central-directory record (+${i - eocd})`;
      if (i >= cd) return `central directory (+${i - cd})`;
      const e = entries(buf).filter((x) => x.offset <= i).pop();
      return e ? `local data of ${e.name} (+${i - e.offset})` : "before the first file";
    };
    lines.push(`sizes ${a.length} / ${b.length}; first difference at byte ${i}: ${where(a)} / ${where(b)}`);
    const hex = (buf) => buf.subarray(Math.max(0, i - 8), i + 24).toString("hex");
    lines.push(`bytes around it: ${hex(a)} / ${hex(b)}`);
  }
  return lines;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  if (args[0] === "--diff" && args.length === 3) {
    const lines = diff(readFileSync(args[1]), readFileSync(args[2]));
    for (const l of lines) console.log(l);
    process.exit(lines.length ? 1 : 0);
  } else if (args.length === 2) {
    const { apk, signed } = unsign(readFileSync(args[0]));
    if (!signed) {
      console.error(`${args[0]}: no APK Signing Block`);
      process.exit(1);
    }
    writeFileSync(args[1], apk);
  } else {
    console.error("usage: apk-unsign.mjs <signed.apk> <out.apk> | --diff <a.apk> <b.apk>");
    process.exit(2);
  }
}
