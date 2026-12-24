// Encrypted attachments in R2.
//
// The browser encrypts each file with a fresh AES-256-GCM key before upload
// (src/client/files.ts) and sends that key to the group inside an MLS
// message. So R2 holds ciphertext only, and the server never learns the file
// name, type or key. What it does see: the room, who uploaded, the size, and
// who downloads when.
//
// Only current members of a room may upload to it or download from it. The
// check uses the D1 mirror of the room's member list (the room DO updates it
// in the same step that accepts a commit).
import { Hono } from "hono";
import { requireDevice, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { hit, tooMany } from "./ratelimit.js";
import { fileBucket } from "../shared/pad.js";
import { demoOn } from "./registration.js";
import { tr } from "./lang.js";

export interface FilesEnv extends AuthEnv {
  FILES: R2Bucket;
  /** Largest attachment, in MB (ciphertext). Default 25 (5 on a demo). */
  FILE_MAX_MB?: string;
  /** Total attachment bytes one user may store, in MB. Default 1024 (20 on a demo). */
  FILE_QUOTA_MB?: string;
  /** "on": a public demo (demo.ts). */
  DEMO?: string;
}

const UPLOADS_PER_HOUR = { max: 200, windowMs: 3600_000 };
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MB = 1024 * 1024;

/** Largest plaintext a member may attach. */
type Ctx = { env: FilesEnv; req: { header(name: string): string | undefined } };
export const maxFileBytes = (c: Ctx) => (Number(c.env.FILE_MAX_MB) || (demoOn(c) ? 5 : 25)) * MB;
/** Largest upload: the plaintext limit, padded to its size bucket (shared/pad.ts), plus the GCM tag. */
const maxUploadBytes = (c: Ctx) => fileBucket(maxFileBytes(c) + 1) + 16;

async function isMember(db: D1Database, room: string, user: string) {
  return !!(await membership(db, room, user));
}

/** Null if not a member. vanish: the room's disappearing-message timer is on. */
async function membership(db: D1Database, room: string, user: string): Promise<{ vanish: boolean } | null> {
  const row = await db
    .prepare("SELECT (SELECT r.vanish_s FROM rooms r WHERE r.id = m.room) AS vanish_s FROM room_members m WHERE m.room=? AND m.user=?")
    .bind(room, user)
    .first<{ vanish_s: number | null }>();
  return row && { vanish: !!row.vanish_s };
}

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const files = new Hono<{ Bindings: FilesEnv; Variables: Vars }>();

// Upload: the body is the ciphertext. Returns the id to put in the message.
files.post("/:room/files", sameOrigin, requireDevice, async (c) => {
  const room = c.req.param("room");
  if (!ROOM_RE.test(room)) return c.json({ error: "bad room" }, 400);
  if (!(await isMember(c.env.DB, room, c.var.user))) return c.json({ error: tr(c, "你不是这个群的成员") }, 403);

  const max = maxUploadBytes(c);
  const declared = Number(c.req.header("content-length"));
  if (!Number.isFinite(declared) || declared <= 0) return c.json({ error: tr(c, "需要 Content-Length") }, 411);
  if (declared > max) return c.json({ error: tr(c, "文件太大（上限 {mb} MB）", { mb: maxFileBytes(c) / MB }) }, 413);

  const wait = await hit(c.env.DB, `upload:${c.var.user}`, UPLOADS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);

  const quota = (Number(c.env.FILE_QUOTA_MB) || (demoOn(c) ? 20 : 1024)) * MB;
  const noSpace = () => c.json({ error: tr(c, "附件空间用完了（每人 {mb} MB）", { mb: quota / MB }) }, 413);
  // Before reading the body; what counts is the check below.
  const used = (await c.env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE uploader=?").bind(c.var.user).first<number>("n")) ?? 0;
  if (used + declared > quota) return noSpace();

  // Bounded by the Content-Length check above (Workers enforce it on the body).
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (body.byteLength !== declared || body.byteLength > max) return c.json({ error: "body length mismatch" }, 400);

  const id = randomId();
  // The row first, and only if it still fits (several uploads can arrive at
  // once). Everything that deletes attachments goes by the rows, so an object
  // without one would stay forever; a row without an object expires.
  const row = await c.env.DB.prepare(
    `INSERT INTO files (id, room, uploader, size, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT COALESCE(SUM(size), 0) FROM files WHERE uploader=?3) + ?4 <= ?6`,
  )
    .bind(id, room, c.var.user, body.byteLength, Date.now(), quota)
    .run();
  if (!row.meta.changes) return noSpace();
  try {
    await c.env.FILES.put(`${room}/${id}`, body, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { uploader: c.var.user },
    });
  } catch (e) {
    await c.env.DB.prepare("DELETE FROM files WHERE id=?").bind(id).run();
    throw e;
  }
  return c.json({ id, size: body.byteLength });
});

// Download the ciphertext. Members only; the bytes are useless without the key
// from the MLS message, but there is no reason to hand them to anyone else.
files.get("/:room/files/:id", requireDevice, async (c) => {
  const { room, id } = c.req.param();
  if (!ROOM_RE.test(room) || !ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const member = await membership(c.env.DB, room, c.var.user);
  if (!member) return c.json({ error: tr(c, "你不是这个群的成员") }, 403);
  const obj = await c.env.FILES.get(`${room}/${id}`);
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(obj.size),
      // Never rendered by the browser: it is ciphertext, decrypted in script.
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      // With disappearing messages on, the browser keeps no copy past them.
      "cache-control": member.vanish ? "private, no-store" : "private, max-age=31536000, immutable",
    },
  });
});
