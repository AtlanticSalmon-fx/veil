// Encrypted avatars in R2.
//
// The browser shrinks the picture, pads it to a fixed size and encrypts it
// with a fresh AES-256-GCM key (src/client/avatar.ts); the key goes to the
// group inside MLS, with the display name or the group's name. So the server
// holds blobs that all have the same size and that it cannot open. It knows
// who uploaded an avatar and when, and for a group avatar, for which group.
//
// Download needs no login: the id is random (128 bits) and the bytes are
// useless without the key, and this way the server is not told who looks at
// whose avatar (the page fetches it without the cookie).
import { Hono } from "hono";
import { requireDevice, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { hit, tooMany } from "./ratelimit.js";
import { AVATAR_BLOB_BYTES } from "../shared/avatar.js";
import { tr, type Who } from "./lang.js";

export interface AvatarsEnv extends AuthEnv {
  FILES: R2Bucket;
}

const UPLOADS_PER_HOUR = { max: 30, windowMs: 3600_000 };
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const key = (id: string) => `avatars/${id}`;

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Whose avatar this request is about: mine, or (owner and admins only) a group's. */
async function scopeOf(db: D1Database, user: string, room: string | undefined, who: Who): Promise<string | Response> {
  if (!room) return `u:${user}`;
  if (!ROOM_RE.test(room)) return Response.json({ error: "bad room" }, { status: 400 });
  const role = await db.prepare("SELECT role FROM room_members WHERE room=? AND user=?").bind(room, user).first<string>("role");
  if (role !== "owner" && role !== "admin") return Response.json({ error: tr(who, "只有群主和管理员能换群头像") }, { status: 403 });
  return `r:${room}`;
}

/** Delete this scope's avatars, except `keep`. */
async function dropOthers(env: AvatarsEnv, scope: string, keep = "") {
  const old = await env.DB.prepare("SELECT id FROM avatars WHERE scope=? AND id<>?").bind(scope, keep).all<{ id: string }>();
  if (!old.results.length) return;
  await env.FILES.delete(old.results.map((r) => key(r.id)));
  await env.DB.batch(old.results.map((r) => env.DB.prepare("DELETE FROM avatars WHERE id=?").bind(r.id)));
}

export const avatars = new Hono<{ Bindings: AvatarsEnv; Variables: Vars }>();

// Upload: the body is the ciphertext. ?room=<id> for a group's avatar. The
// new one replaces the one before it.
avatars.post("/avatars", sameOrigin, requireDevice, async (c) => {
  const scope = await scopeOf(c.env.DB, c.var.user, c.req.query("room"), c);
  if (typeof scope !== "string") return scope;
  if (Number(c.req.header("content-length")) !== AVATAR_BLOB_BYTES) return c.json({ error: tr(c, "头像大小不对") }, 400);
  const wait = await hit(c.env.DB, `avatar:${c.var.user}`, UPLOADS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (body.byteLength !== AVATAR_BLOB_BYTES) return c.json({ error: tr(c, "头像大小不对") }, 400);

  const id = randomId();
  await c.env.FILES.put(key(id), body, { httpMetadata: { contentType: "application/octet-stream" } });
  await c.env.DB.prepare("INSERT INTO avatars (id, scope, uploader, created_at) VALUES (?, ?, ?, ?)").bind(id, scope, c.var.user, Date.now()).run();
  await dropOthers(c.env, scope, id);
  return c.json({ id });
});

// Remove my avatar (or, with ?room=<id>, the group's).
avatars.delete("/avatars", sameOrigin, requireDevice, async (c) => {
  const scope = await scopeOf(c.env.DB, c.var.user, c.req.query("room"), c);
  if (typeof scope !== "string") return scope;
  await dropOthers(c.env, scope);
  return c.json({ ok: true });
});

avatars.get("/avatars/:id", async (c) => {
  const id = c.req.param("id");
  if (!ID_RE.test(id)) return c.json({ error: "not found" }, 404);
  const obj = await c.env.FILES.get(key(id));
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(obj.size),
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      // The id names exactly these bytes: a new avatar gets a new id.
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
});
