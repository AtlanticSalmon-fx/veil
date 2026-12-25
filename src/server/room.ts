// One Durable Object per room. It keeps the member list and roles, orders MLS
// commits (exactly one wins per epoch), stores ciphertext in its own SQLite
// and fans it out over WebSockets. It never has keys: see worker.ts for the
// overview and docs/metadata.md for what it does and does not learn.
// This file has what the worker calls and what clients send; the tables,
// expiry, storage allowance, sockets and notifications are in room/base.ts,
// the limits and frame types in room/protocol.ts.
import type { LinkProof } from "../shared/admit.js";
import { HOOKS_MAX, HOOK_ID_RE, hookBearerBytes, hookIdFor, hookTokenHash } from "../shared/hook.js";
import { isDeviceId } from "./devices.js";
import { mayAdd } from "./consent.js";
import { SUITE_PQ } from "./keypackages.js";
import { langOf, tr } from "./lang.js";
import { DAY, dropRoomFiles, serverRetentionDays } from "./retention.js";
import type { Lang } from "../shared/i18n/index.js";
import { RoomBase } from "./room/base.js";
import {
  type Attachment, type ClientMsg, type CommitChanges, type DeviceRef, type LogRow, type Role, type SealedResult,
  APP_EPOCH_GRACE, BACKLOG_PAGE, HEX64, HOOK_DAY_KB, HOOK_PER_MINUTE, MAX_CHANGES, MAX_COMMIT_FRAME, MAX_FRAME, MAX_NEW_GROUP, SEALED_PER_MINUTE, VANISH_MAX,
  cid, frameHeader, hookShim, sha256Hex,
} from "./room/protocol.js";

export { MAX_FRAME, MAX_COMMIT_FRAME, ROOM_RE, roomStub, type CommitChanges, type Member, type Role, type SealedResult } from "./room/protocol.js";

export class Room extends RoomBase {
  /** Debug: move every entry `days` back in time, then expire. Returns the pruned mark. */
  async debugAge(days: number) {
    this.sql.exec("UPDATE log SET at = at - ?", days * DAY);
    this.prune();
    return this.metaGet("pruned");
  }

  /** Debug: move every entry back by `ms`, then expire as the alarm would. */
  async debugAgeMs(ms: number) {
    this.sql.exec("UPDATE log SET at = at - ?", ms);
    const id = this.infoGet("id");
    if (id) await this.env.DB.prepare("UPDATE files SET created_at = created_at - ? WHERE room=?").bind(ms, id).run();
    await this.alarm();
    return this.metaGet("pruned");
  }

  async alarm() {
    const quiet = this.metaGet("quiet_due");
    if (quiet && quiet <= Date.now() + 1000) await this.announce(false).catch((e) => console.error("poke", e));
    const mirror = this.metaGet("mirror_due");
    if (mirror && mirror <= Date.now() + 1000) await this.mirror();
    this.prune();
    await this.pruneFiles().catch((e) => console.error("vanish files", e));
    await this.scheduleExpiry();
  }

  private sealedWindow = { start: 0, n: 0 };

  /**
   * A chat message posted without login (sealed sender). The token proves
   * the poster can derive this epoch's send token from MLS, so is in the
   * group; nothing says who. Returns an HTTP status and body for the worker.
   * Losing a race with a commit is normal, so that answers 200 with ok:false
   * and a reason (the client re-encrypts), not an HTTP error.
   */
  async sealed(m: { id: string; epoch: number; data: string; token: string; quiet?: boolean; lang?: Lang }): Promise<SealedResult> {
    const lang = m.lang ?? "zh";
    if (!this.infoGet("id")) return { status: 404, body: { error: "no such room" } };
    const h = frameHeader(m.data);
    if (!h || h.kind !== "app" || h.epoch !== m.epoch) return { status: 400, body: { error: "frame header does not match" } };
    let hash: string;
    try {
      hash = await sha256Hex(m.token);
    } catch {
      return { status: 400, body: { error: "bad token" } };
    }
    /** Why this post is not taken as the room stands now, or null: the epoch is open and the token is its token. */
    const refused = (): SealedResult | null => {
      const current = this.epoch;
      if (!this.isCurrentGroup(h.group) || m.epoch > current || m.epoch < current - APP_EPOCH_GRACE) {
        return { status: 200, body: { ok: false, reason: "stale-epoch", epoch: current } };
      }
      const want = this.sql.exec<{ hash: string }>("SELECT hash FROM send_tokens WHERE epoch=?", m.epoch).toArray()[0]?.hash;
      // No token for an older epoch: a commit removed someone, so the old
      // epoch is closed. For the current one: nobody registered it yet.
      if (!want) return { status: 200, body: { ok: false, reason: m.epoch === current ? "no-token" : "stale-epoch", epoch: current } };
      if (want !== hash) return { status: 403, body: { reason: "bad-token", epoch: current } };
      // The room waits for a new epoch (locked()): devices that may no longer
      // post still hold this token, so until a commit starts one, nothing is
      // taken. A member's device answers this by making that commit and
      // sending again (src/client/sealed.ts: the same as for a wrong token).
      if (this.metaGet("rotate")) return { status: 403, body: { reason: "bad-token", epoch: current } };
      return null;
    };
    // The token first. This route takes no login, so anyone who knows the
    // room's id can post to it: what they send without the token must count
    // against nothing, neither the room's rate below nor the owner's
    // allowance (admit), or a stranger could stop the group, and every group
    // of its owner, from sending.
    const early = refused();
    if (early) return early;
    const now = Date.now();
    if (now - this.sealedWindow.start > 60_000) this.sealedWindow = { start: now, n: 0 };
    if (++this.sealedWindow.n > SEALED_PER_MINUTE) return { status: 429, body: { error: tr(lang, "发得太快了") } };
    const full = await this.admit(m.data.length, lang);
    if (full) return { status: 429, body: { error: full } };
    // admit() may have waited: the epoch may have closed. No awaits from here to the insert.
    const late = refused();
    if (late) return late;
    const seq = this.sql
      .exec<{ seq: number }>(
        "INSERT INTO log (kind, epoch, sender, device, data, cid, at) VALUES ('app', ?, '', NULL, ?, ?, ?) RETURNING seq",
        m.epoch, m.data, m.id, now,
      )
      .one().seq;
    this.broadcast({ t: "msg", seq, kind: "app", epoch: m.epoch, data: m.data, id: m.id, at: now }, true);
    this.changed(!m.quiet);
    await this.scheduleExpiry();
    return { status: 200, body: { ok: true, seq } };
  }

  private hookWindows = new Map<string, { start: number; n: number }>();

  /**
   * A notification delivered to a webhook (shared/hook.ts): ciphertext only
   * members can open, authorised by the webhook's delivery token. It is not
   * tied to an MLS epoch, so the sender need not follow the group. Stored
   * and expired like a chat message. `token`: as in the Authorization
   * header; `data`: base64.
   */
  async hook(m: { hook: string; token: string; data: string; lang?: Lang }): Promise<SealedResult> {
    const lang = m.lang ?? "zh";
    // One answer for "no such group", "no such webhook" and "wrong token".
    const refuse: SealedResult = { status: 403, body: { error: "unknown webhook or wrong token" } };
    if (!this.infoGet("id")) return refuse;
    const hash = await hookTokenHash(hookBearerBytes(m.token));
    const want = () => this.sql.exec<{ hash: string }>("SELECT hash FROM hooks WHERE id=?", m.hook).toArray()[0]?.hash;
    if (want() !== hash) return refuse;
    const now = Date.now();
    let w = this.hookWindows.get(m.hook);
    if (!w || now - w.start > 60_000) this.hookWindows.set(m.hook, (w = { start: now, n: 0 }));
    if (++w.n > HOOK_PER_MINUTE) return { status: 429, body: { error: tr(lang, "发得太快了") } };
    // All of the room's webhooks together, per day (kept in storage: the room may sleep in between).
    if (now - this.metaGet("hook_day") > DAY) {
      this.sql.exec("UPDATE meta SET v=? WHERE k='hook_day'", now);
      this.sql.exec("UPDATE meta SET v=0 WHERE k='hook_bytes'");
    }
    if (this.metaGet("hook_bytes") + m.data.length > (this.testLimits.hook || HOOK_DAY_KB) * 1024) {
      return { status: 429, body: { error: tr(lang, "这个群的 Webhook 今天发的通知太多了，请明天再试") } };
    }
    const full = await this.admit(m.data.length, lang);
    if (full) return { status: 429, body: { error: full } };
    // admit() may have waited: the webhook may be gone.
    if (want() !== hash) return refuse;
    this.sql.exec("UPDATE meta SET v=v+? WHERE k='hook_bytes'", m.data.length);
    const seq = this.sql
      .exec<{ seq: number }>("INSERT INTO log (kind, epoch, sender, device, data, cid, at) VALUES ('hook', ?, ?, NULL, ?, '', ?) RETURNING seq", this.epoch, m.hook, m.data, now)
      .one().seq;
    const item = { t: "msg", seq, kind: "hook", epoch: this.epoch, sender: m.hook, data: m.data, at: now };
    const old = JSON.stringify({ t: "msg", ...hookShim(item) });
    const cur = JSON.stringify(item);
    for (const ws of this.sockets((a) => !a.paging)) {
      try {
        ws.send((ws.deserializeAttachment() as Attachment).hooks ? cur : old);
      } catch {}
    }
    this.changed(true);
    await this.scheduleExpiry();
    return { status: 200, body: { ok: true } };
  }

  /** Owner or admin: add a webhook (the hash of its delivery token), or delete one. */
  private async setHook(ws: WebSocket, user: string, msg: { id: string; hook: unknown; hash: unknown }) {
    const lang = this.langOf(ws);
    const id = typeof msg.hook === "string" && HOOK_ID_RE.test(msg.hook) ? msg.hook : "";
    // The id a new webhook with this token must have (shared/hook.ts hookIdFor).
    const fits = typeof msg.hash === "string" && HEX64.test(msg.hash) ? await hookIdFor(msg.hash) : "";
    // No awaits from here on. (The role is read after the one above.)
    const myRole = this.member(user)?.role ?? "member";
    const have = id ? this.sql.exec<{ hash: string }>("SELECT hash FROM hooks WHERE id=?", id).toArray()[0]?.hash : undefined;
    const err =
      myRole === "member" ? tr(lang, "只有群主和管理员能管理 Webhook")
      : !id || (msg.hash !== null && (typeof msg.hash !== "string" || !HEX64.test(msg.hash))) ? "bad webhook"
      : msg.hash !== null && have !== undefined && have !== msg.hash ? "webhook exists"
      // An id belongs to one token. So an id members' devices already know
      // (they keep its key) cannot be registered for somebody else's token.
      : msg.hash !== null && have === undefined && id !== fits ? "bad webhook"
      // A deleted webhook's id is not registered again (its key is still on members' devices).
      : msg.hash !== null && have === undefined && this.sql.exec("SELECT 1 FROM hooks_gone WHERE id=?", id).toArray().length ? "webhook exists"
      : msg.hash !== null && have === undefined && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hooks").one().n >= HOOKS_MAX ? tr(lang, "一个群最多 {n} 个 Webhook", { n: HOOKS_MAX })
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    if (msg.hash === null) {
      this.dropHooks("id=?", id);
      this.hookWindows.delete(id);
    } else this.sql.exec("INSERT OR IGNORE INTO hooks (id, hash, at, by) VALUES (?, ?, ?, ?)", id, msg.hash as string, Date.now(), user);
    this.send(ws, { t: "ok", id: msg.id });
  }

  /**
   * The account was suspended (moderation.ts): the webhooks it added stop
   * working, as when it is removed. The member row stays (its devices are
   * taken out of the group by the others), so this is said separately.
   */
  async dropHooksOf(user: string) {
    if (!this.sql.exec("SELECT 1 FROM hooks WHERE by=? LIMIT 1", user).toArray().length) return;
    this.dropHooks("by=?", user);
    this.broadcast(this.membersFrame());
  }

  /** Tests only (VEIL_DEBUG): caps for this room, MB (hook: all webhooks per day, KB). */
  async debugLimits(max: number, day: number, hook = 0, page = 0, mirrorFails = 0, slow = 0) {
    if (this.env.VEIL_DEBUG !== "1") return { ok: false };
    this.testLimits = { max, day, hook, page, mirrorFails, slow };
    this.pausedUntil = 0;
    this.unbilled = 0;
    return { ok: true, size: this.ctx.storage.sql.databaseSize };
  }


  /** Tests only (VEIL_DEBUG): D1's copy of the member list was replaced (a restored backup); compare again at the next connection. */
  async debugUnmirror() {
    const id = this.infoGet("id");
    if (this.env.VEIL_DEBUG !== "1" || !id) return { ok: false };
    await this.env.DB.prepare("DELETE FROM room_members WHERE room=? AND role != 'owner'").bind(id).run();
    this.sql.exec("UPDATE meta SET v=0 WHERE k='mirror_checked'");
    return { ok: true };
  }

  /**
   * Where this room's log is, for a member's device that is not connected:
   * it connects if `seq` is past what it has, or if `work` (when something
   * last started waiting for a commit this user may make) is news to it.
   */
  async head(user: string): Promise<{ seq: number; work: number } | null> {
    const me = this.member(user);
    if (!me) return null;
    const seq = this.sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM log").one().m ?? 0;
    return { seq, work: this.workFor(me.role) };
  }

  /** Called once by the worker when the room is created. */
  async init(id: string, owner: string) {
    if (this.sql.exec("SELECT 1 FROM members LIMIT 1").toArray().length) throw new Error("room already exists");
    this.sql.exec("INSERT INTO info VALUES ('id', ?)", id);
    this.sql.exec("INSERT INTO members VALUES (?, 'owner', 0, ?)", owner, Date.now());
    await this.env.DB.prepare("INSERT INTO rooms (id, owner, created_at) VALUES (?, ?, ?)").bind(id, owner, Date.now()).run();
    await this.mirror();
  }

  /** Demo mode's daily wipe (demo.ts): forget everything and drop every connection. */
  async wipe() {
    for (const ws of this.ctx.getWebSockets()) ws.close(4001, "wiped");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schema();
  }

  async dump() {
    return {
      epoch: this.epoch,
      members: this.memberList(),
      log: this.sql.exec("SELECT seq, kind, epoch, sender, device, data, at FROM log ORDER BY seq").toArray(),
      tokens: this.sql.exec("SELECT epoch, hash FROM send_tokens ORDER BY epoch").toArray(),
      hooks: this.sql.exec("SELECT id, hash, at, by FROM hooks ORDER BY at, id").toArray(),
      pruned: this.metaGet("pruned"),
      retention: this.retentionInfo(),
      welcome: this.sql
        .exec("SELECT w.user, w.device, w.seq, CASE WHEN w.data != '' THEN w.data ELSE d.data END AS data FROM welcome w LEFT JOIN welcome_data d ON d.seq = w.seq")
        .toArray(),
      welcomeData: this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM welcome_data").one().n,
      reinit: this.metaGet("reinit"),
      gid: this.infoGet("gid") ?? null,
    };
  }

  async fetch(req: Request): Promise<Response> {
    // Only reachable through the worker, which sets this from the session.
    const user = req.headers.get("x-veil-user");
    const device = req.headers.get("x-veil-device");
    const lang = langOf(req);
    if (!user || !device) return new Response("no user", { status: 401 });
    if (!this.member(user)) {
      return new Response(JSON.stringify({ error: tr(lang, "你不是这个群的成员") }), { status: 403, headers: { "content-type": "application/json" } });
    }
    const pair = new WebSocketPair();
    // Hibernation API: the DO can sleep while sockets stay open.
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ user, device, ready: false, lang } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** The account's sessions were ended (ssoRecheck.ts lock): close its connections here (`device`: it logged out, only its own). It stays a member. */
  async signedOut(user: string, device?: string) {
    for (const s of this.ctx.getWebSockets()) {
      const a = s.deserializeAttachment() as Attachment | null;
      if (a?.user === user && (!device || a.device === device)) this.closeWithNote(s, "signedOut", 4012, "signed out");
    }
  }

  /**
   * The identity provider no longer vouches for `user` (ssoRecheck.ts lock).
   * Their sessions are gone, so their devices get nothing more from here;
   * but posting takes no login (sealed()), only the epoch's send token,
   * which those devices still have. So the group moves to a new epoch: the
   * next commit closes the earlier ones at once (onCommit), and until there
   * is one, members' devices are asked to make one that changes nobody
   * (src/client/membership.ts). The locked devices cannot fetch it; when the
   * person signs in again they catch up from the log like any device that
   * was away.
   */
  async locked(user: string) {
    if (!this.member(user)) return;
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('rotate', 1)");
    this.broadcast(this.membersFrame());
    await this.needsWork(user, false, this.memberList().map((m) => m.user).filter((u) => u !== user));
  }

  /**
   * Close a socket from a call by the Worker (not from one of its own
   * messages), saying why in a message first. When this object was asleep,
   * the close alone can sit unsent until something next wakes it (seen with
   * the Sync object, sync.ts revoked()); the client acts on the message.
   */
  private closeWithNote(ws: WebSocket, t: "revoked" | "signedOut", code: number, reason: string) {
    try {
      ws.send(JSON.stringify({ t }));
      ws.close(code, reason);
    } catch {}
  }

  /**
   * A user's devices changed (devices.ts): tell members, whose clients add the
   * new device to the MLS group or remove the revoked one. A revoked device
   * loses its connections right away.
   */
  async devicesChanged(user: string, revoked: string | null) {
    if (revoked) {
      this.sql.exec("DELETE FROM welcome WHERE device=?", revoked);
      this.dropUnusedWelcomes();
      for (const s of this.ctx.getWebSockets()) {
        const a = s.deserializeAttachment() as Attachment | null;
        if (a?.device === revoked) this.closeWithNote(s, "revoked", 4010, "device revoked");
      }
      // It still holds this epoch's send token, and posting takes no login
      // (sealed()): nothing is taken until a commit starts a new epoch, the
      // same as for a locked account (locked()). The commit that removes the
      // device is that commit; where the device was never in this group, the
      // first member to send makes one that changes nobody.
      if (this.member(user)) this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('rotate', 1)");
    }
    this.broadcast({ t: "devices", user });
    // Their own other devices go first, then the owner and admins (as
    // defaultSyncDelay on the client); anyone else does it when they connect.
    if (this.member(user)) await this.needsWork(user, false, [user, ...this.managers()]);
  }

  /**
   * A room that holds only `user` (their favourites), given up: they lost
   * every device that could read it. Nothing in it can be read any more, so
   * it is emptied and drops out of their room list.
   */
  async abandon(user: string): Promise<boolean> {
    const members = this.memberList();
    if (members.length !== 1 || members[0].user !== user) return false;
    for (const ws of this.ctx.getWebSockets()) ws.close(4011, "room closed");
    this.sql.exec("DELETE FROM log; DELETE FROM welcome; DELETE FROM welcome_data; DELETE FROM send_tokens; DELETE FROM hooks; DELETE FROM work; DELETE FROM members; UPDATE meta SET v=0 WHERE k='epoch';");
    await this.mirror();
    const id = this.infoGet("id");
    if (id) {
      await this.env.DB.prepare("DELETE FROM rooms WHERE id=?").bind(id).run();
      // Its attachments too: nobody can read them, and they count against the uploader.
      await dropRoomFiles(this.env, id);
    }
    return true;
  }

  /** Someone accepted an invite to this room: owners and admins (online) add them. */
  async inviteAccepted(user: string, by: string, proof: LinkProof | null = null) {
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      const m = this.member(a.user);
      if (m && m.role !== "member") this.send(ws, { t: "accepted", user, by, ...(proof ? { proof } : {}) });
    }
    await this.needsWork(user, true, this.managers());
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    // Anyone in the room can send anything here. A frame that trips over
    // something gets an error back, and the next frame is handled as usual.
    try {
      await this.onFrame(ws, raw);
    } catch (e) {
      console.log(`room: frame failed: ${(e as Error)?.stack ?? e}`);
      try {
        this.send(ws, { t: "error", error: "internal error" });
      } catch {}
    }
  }

  private async onFrame(ws: WebSocket, raw: string | ArrayBuffer) {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    if (text.length > MAX_COMMIT_FRAME * 2.2) return this.send(ws, { t: "error", error: "frame too large" });
    let msg: ClientMsg;
    try {
      msg = JSON.parse(text);
    } catch {
      return this.send(ws, { t: "error", error: "bad json" });
    }
    if (!msg || typeof msg !== "object") return this.send(ws, { t: "error", error: "bad json" });
    const att = ws.deserializeAttachment() as Attachment;
    const user = att.user;
    const device = att.device;
    const me = this.member(user);
    if (!me) {
      // Removed while connected (or a socket that slipped through).
      ws.close(4003, "not a member");
      return;
    }

    if (msg.t === "hello") return this.onHello(ws, att, me, msg);
    if (!att.ready) return this.send(ws, { t: "error", error: "say hello first" });

    if (msg.t === "away") {
      ws.serializeAttachment({ ...att, away: msg.away === true } satisfies Attachment);
      if (msg.away !== true) this.sql.exec("DELETE FROM push_sent WHERE device=?", device);
      return;
    }
    if (msg.t === "more") {
      // (Without a page before it there is nothing more to send.)
      if (att.paging && Number.isSafeInteger(msg.after)) this.sendBacklog(ws, Math.max(msg.after, me.joined_seq), true, false);
      return;
    }
    if (msg.t === "role") return this.setRole(ws, user, me.role, msg);
    if (msg.t === "retention") return this.setRetention(ws, me.role, msg);
    if (msg.t === "vanish") return this.setVanish(ws, me.role, msg);
    if (msg.t === "hook") return this.setHook(ws, user, msg);
    if (msg.t === "token") {
      // Normally the committer registers the token with its commit; this is
      // for epoch 0 and for rooms from before sealed sender. First one wins.
      if (msg.epoch === this.epoch && !this.metaGet("reinit") && typeof msg.hash === "string" && HEX64.test(msg.hash)) {
        this.sql.exec("INSERT OR IGNORE INTO send_tokens VALUES (?, ?)", msg.epoch, msg.hash);
      }
      if (msg.id) this.send(ws, { t: "ok", id: msg.id });
      return;
    }

    if (msg.t === "joined") return this.onJoined(user, device, msg);
    if (msg.t === "commit" || msg.t === "app") {
      const max = msg.t === "commit" ? MAX_COMMIT_FRAME : MAX_FRAME;
      // A welcome that is not a string is junk: String() of it can throw
      // (an object whose toString is not a function), so it is refused as is.
      if (msg.t === "commit" && msg.welcome !== undefined && typeof msg.welcome !== "string") {
        return this.send(ws, { t: "error", id: msg.id, error: "bad welcome" });
      }
      if (typeof msg.data !== "string" || msg.data.length > max || (msg.t === "commit" && typeof msg.welcome === "string" && msg.welcome.length > MAX_COMMIT_FRAME)) {
        return this.send(ws, { t: "error", id: msg.id, error: "frame too large" });
      }
      const h = frameHeader(msg.data);
      if (!h || h.kind !== msg.t || h.epoch !== msg.epoch) {
        return this.send(ws, { t: "error", id: msg.id, error: "frame header does not match" });
      }
    }
    if (msg.t === "commit") return this.onCommit(ws, att, msg, frameHeader(msg.data)!.group);
    if (msg.t === "app") return this.onApp(ws, att, msg, frameHeader(msg.data)!.group);
  }

  /**
   * A device joined the group from its Welcome and saved its state: the
   * Welcome is no use any more, and it records which device joined when
   * (docs/metadata.md, B). Only this device's own rows go.
   */
  private onJoined(user: string, device: string, msg: Extract<ClientMsg, { t: "joined" }>) {
    const seq = Number(msg.seq);
    if (!Number.isSafeInteger(seq)) return;
    // (Rows without a device are from before multi-device: the user's only one.)
    this.sql.exec("DELETE FROM welcome WHERE seq<=? AND (device=? OR (device IS NULL AND user=?))", seq, device, user);
    this.dropUnusedWelcomes();
  }

  /** Welcome contents no device is waiting for. */
  private dropUnusedWelcomes() {
    this.sql.exec("DELETE FROM welcome_data WHERE seq NOT IN (SELECT seq FROM welcome)");
  }

  /** A device (re)connected: who is here, pending Welcomes, then what it missed. */
  private async onHello(ws: WebSocket, att: Attachment, me: { role: Role; joined_seq: number }, msg: Extract<ClientMsg, { t: "hello" }>) {
    const { user, device } = att;
    const hooks = Array.isArray(msg.caps) && msg.caps.includes("hook");
    ws.serializeAttachment({ ...att, ready: true, hooks } satisfies Attachment);
    // Back online: the next message may notify again.
    this.sql.exec("DELETE FROM push_sent WHERE device=?", device);
    this.send(ws, this.membersFrame());
    this.send(ws, this.retentionInfo());
    // Pending welcome first, so a new device knows where to start reading.
    // (Rows without a device are from before multi-device.)
    const welcomes = this.sql
      .exec<{ seq: number; data: string }>(
        `SELECT w.seq, CASE WHEN w.data != '' THEN w.data ELSE d.data END AS data
         FROM welcome w LEFT JOIN welcome_data d ON d.seq = w.seq
         WHERE w.user=? AND (w.device=? OR w.device IS NULL) ORDER BY w.seq`,
        user, device,
      )
      .toArray()
      .filter((w) => typeof w.data === "string" && w.data);
    for (const w of welcomes) this.send(ws, { t: "welcome", seq: w.seq, data: w.data });
    // Nothing from before they joined: it was never encrypted for them. A
    // device that is not in the group yet only needs what follows its
    // (first) Welcome (none yet: nothing). A second one is for the group
    // that replaced it after a ReInit: the device gets there through it.
    const from =
      msg.joined === false
        ? welcomes.length ? welcomes[0].seq : Number.MAX_SAFE_INTEGER
        : Math.max(typeof msg.since === "number" ? msg.since || 0 : 0, me.joined_seq);
    // Messages this device should have got but that expired meanwhile.
    const expired = msg.joined !== false && from < this.metaGet("pruned");
    this.sendBacklog(ws, from, Array.isArray(msg.caps) && msg.caps.includes("pages"), expired);
    this.ctx.waitUntil(this.checkMirror().catch((e) => console.error("mirror check", e)));
    // Owners and admins: people who accepted an invite while nobody could add them.
    if (me.role !== "member") {
      const ok = await this.env.DB.prepare("SELECT user, by, proof FROM room_invites WHERE room=? AND status='accepted'")
        .bind(this.infoGet("id") ?? "")
        .all<{ user: string; by: string; proof: string | null }>();
      for (const r of ok.results) this.send(ws, { t: "accepted", user: r.user, by: r.by, ...(r.proof ? { proof: JSON.parse(r.proof) } : {}) });
    }
  }

  /**
   * The log after `from`. In pages for a device that knows them: until it
   * has the last one, new entries are not sent to it as they come (they
   * would be ahead of what it has read), but are on a later page.
   */
  private sendBacklog(ws: WebSocket, from: number, pages: boolean, expired: boolean) {
    const att = ws.deserializeAttachment() as Attachment;
    const limit = pages ? this.testLimits.page || BACKLOG_PAGE : Infinity;
    const items: unknown[] = [];
    let size = 0;
    let next = from;
    let more = false;
    for (const { changes, ...r } of this.sql.exec<LogRow>("SELECT seq, kind, epoch, sender, device, data, cid AS id, at, changes FROM log WHERE seq > ? ORDER BY seq", from)) {
      const bytes = r.data.length + (changes?.length ?? 0) + 200;
      if (items.length && size + bytes > limit) {
        more = true;
        break;
      }
      items.push(r.kind === "hook" && !att.hooks ? hookShim(r) : typeof changes === "string" ? { ...r, changes: JSON.parse(changes) } : r);
      size += bytes;
      next = r.seq;
    }
    if (!!att.paging !== more) ws.serializeAttachment({ ...att, paging: more } satisfies Attachment);
    this.send(ws, { t: "backlog", epoch: this.epoch, items, expired, ...(more ? { more: true, next } : {}) });
  }

  /**
   * A commit: check what it declares against the sender's rights, then accept
   * it only if it was built on the current epoch (one commit wins per epoch).
   */
  private async onCommit(ws: WebSocket, att: Attachment, msg: Extract<ClientMsg, { t: "commit" }>, group: string) {
    const { user, device } = att;
    const lang = att.lang ?? "zh";
    const refs = (x: unknown): DeviceRef[] | null =>
      x === undefined ? [] : Array.isArray(x) && x.every((r) => typeof r?.user === "string" && isDeviceId(r?.device)) ? x : null;
    const adds = refs(msg.adds);
    const removeDevices = refs(msg.removeDevices);
    const removes = Array.isArray(msg.removes) ? [...new Set(msg.removes.filter((r): r is string => typeof r === "string"))] : [];
    if (!adds || !removeDevices) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "bad device list" });
    // Each device at most once.
    const dup = (l: DeviceRef[]) => new Set(l.map((r) => r.device)).size !== l.length;
    if (dup(adds) || dup(removeDevices)) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "bad device list" });
    if (adds.length + removes.length + removeDevices.length > MAX_CHANGES) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: tr(lang, "一次改动的太多") });
    if (adds.length && typeof msg.welcome !== "string") return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "missing welcome" });
    if (typeof msg.welcome === "string" && msg.welcome.length > MAX_FRAME) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "frame too large" });
    // Device ownership lives in D1. Look it up before the ordering step
    // below, which must not await.
    const owners = await this.deviceOwners([...adds, ...removeDevices].map((r) => r.device));
    // New members must have agreed to join (consent.ts).
    const roomId = this.infoGet("id") ?? "";
    for (const u of new Set(adds.map((a) => a.user).filter((u) => !this.member(u)))) {
      if (!(await mayAdd(this.env.DB, roomId, u))) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: tr(lang, "{user} 还没有同意加入这个群", { user: u }) });
    }
    let meNow = this.member(user);
    if (!meNow) return ws.close(4003, "not a member");
    const allowed = (role: Role) => this.checkMembershipChange(user, role, adds, removes, removeDevices, owners, lang, msg.newGroup ? MAX_NEW_GROUP : MAX_CHANGES);
    const forbidden = allowed(meNow.role);
    if (forbidden) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: forbidden });
    // Removing people always goes through, so a room that is full or over
    // its allowance can still be cleaned up.
    const full = removes.length ? null : await this.admit(msg.data.length + (adds.length ? msg.welcome!.length : 0), lang);
    if (full) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: full });
    // admit() may have waited: check membership and rights again.
    meNow = this.member(user);
    if (!meNow) return ws.close(4003, "not a member");
    const refused = allowed(meNow.role);
    if (refused) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: refused });
    // ReInit (docs/pq.md): a commit that ends this group, then the one that
    // starts its successor. In between nothing else is accepted.
    const pendingSuite = this.metaGet("reinit");
    let reinit: { suite: number; group: string } | undefined;
    if (msg.reinit !== undefined) {
      const r = msg.reinit as { suite?: unknown; group?: unknown } | null;
      const bad =
        meNow.role === "member" ? tr(lang, "只有群主和管理员能升级群的加密方式")
        : this.env.PQ === "off" ? "post-quantum groups are turned off on this server"
        : pendingSuite || msg.newGroup ? "already upgrading"
        : adds.length || removes.length || removeDevices.length ? "a ReInit commit changes nobody"
        : r?.suite !== SUITE_PQ || typeof r.group !== "string" || !r.group || r.group.length > 200 || r.group === group ? "bad reinit"
        : null;
      if (bad) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: bad });
      reinit = { suite: SUITE_PQ, group: r!.group as string };
    }
    if (pendingSuite && !msg.newGroup) {
      // Built on the group that is ending: the sender catches up and waits.
      return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: this.epoch });
    }
    if (msg.newGroup) {
      const bad =
        !pendingSuite ? "no ReInit to start a group for"
        : meNow.role === "member" ? tr(lang, "只有群主和管理员能升级群的加密方式")
        : removes.length || removeDevices.length || adds.some((a) => !this.member(a.user)) ? "the new group has the same members"
        : group !== this.infoGet("reinit_gid") ? "not the group the ReInit announced"
        : null;
      if (bad) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: bad });
    } else if (!reinit && !this.isCurrentGroup(group)) {
      return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: this.epoch });
    }

    // The heart of the ordering check. From here on there are no awaits
    // until the broadcast, so read-check-write is atomic.
    const current = this.epoch;
    if (msg.epoch !== current) {
      return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: current });
    }
    // What this commit was allowed to do. Members refuse a commit whose
    // encrypted content adds or removes anyone not listed here, so the
    // permission check above cannot be bypassed by under-declaring.
    const changes: CommitChanges = {
      adds: adds.map(({ user, device }) => ({ user, device })),
      removes,
      removeDevices: removeDevices.map(({ user, device }) => ({ user, device })),
      ...(reinit ? { reinit } : {}),
      ...(msg.newGroup ? { newGroup: true as const } : {}),
    };
    const seq = this.sql
      .exec<{ seq: number }>(
        "INSERT INTO log (kind, epoch, sender, device, data, cid, at, changes) VALUES ('commit', ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
        msg.epoch, user, device, msg.data, cid(msg.id), Date.now(), JSON.stringify(changes),
      )
      .one().seq;
    this.sql.exec("UPDATE meta SET v=? WHERE k='epoch'", current + 1);
    // Send tokens: the new epoch's comes with the commit. After a removal
    // the previous epoch closes at once, so a removed member cannot post
    // within the grace window; otherwise it stays open for APP_EPOCH_GRACE.
    if (typeof msg.token === "string" && HEX64.test(msg.token)) {
      this.sql.exec("INSERT OR REPLACE INTO send_tokens VALUES (?, ?)", current + 1, msg.token);
    }
    // The same when the room waits for a new epoch because an account was locked (locked()).
    const rotating = this.metaGet("rotate") > 0;
    const removing = removes.length > 0 || removeDevices.length > 0 || rotating;
    this.sql.exec("DELETE FROM send_tokens WHERE epoch < ?", removing ? current + 1 : current + 1 - APP_EPOCH_GRACE);
    if (rotating) this.sql.exec("UPDATE meta SET v=0 WHERE k='rotate'");
    if (reinit) {
      // The group ends here. Its successor starts at epoch 0 (its own
      // numbering), and nobody may post until it does.
      this.sql.exec("UPDATE meta SET v=0 WHERE k='epoch'");
      this.sql.exec("DELETE FROM send_tokens");
      this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('reinit', ?)", reinit.suite);
      this.sql.exec("INSERT OR REPLACE INTO info VALUES ('reinit_gid', ?)", reinit.group);
    } else if (msg.newGroup) {
      // From now on only frames of the new group count.
      this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('reinit', 0)");
      this.sql.exec("INSERT OR REPLACE INTO info VALUES ('gid', ?)", group);
      this.sql.exec("DELETE FROM info WHERE k='reinit_gid'");
    }
    const now = Date.now();
    const newUsers = new Set<string>();
    if (adds.length) this.sql.exec("INSERT INTO welcome_data VALUES (?, ?)", seq, msg.welcome!);
    for (const a of adds) {
      this.sql.exec("INSERT INTO welcome (user, seq, data, device) VALUES (?, ?, '', ?)", a.user, seq, a.device);
      if (!this.member(a.user)) {
        this.sql.exec("INSERT INTO members VALUES (?, 'member', ?, ?)", a.user, seq, now);
        newUsers.add(a.user);
      }
    }
    for (const r of removes) {
      this.sql.exec("DELETE FROM members WHERE user=?", r);
      this.sql.exec("DELETE FROM welcome WHERE user=?", r);
    }
    for (const r of removeDevices) this.sql.exec("DELETE FROM welcome WHERE user=? AND device=?", r.user, r.device);
    this.dropUnusedWelcomes();
    // What D1 is told about them, with the member list (mirror()).
    for (const [u, gone] of [...[...newUsers].map((u) => [u, 0] as const), ...removes.map((u) => [u, 1] as const)]) {
      this.sql.exec("INSERT OR REPLACE INTO mirror_people VALUES (?, ?, ?, ?)", u, gone, user, now);
    }
    // Whatever waited for a commit about these users has had one.
    for (const u of new Set([...adds, ...removeDevices].map((r) => r.user).concat(removes))) this.sql.exec("DELETE FROM work WHERE user=?", u);
    this.broadcast({ t: "msg", seq, kind: "commit", epoch: msg.epoch, sender: user, device, data: msg.data, id: cid(msg.id), changes }, true);
    for (const a of adds) {
      for (const s of this.sockets((x) => x.user === a.user && x.device === a.device)) this.send(s, { t: "welcome", seq, data: msg.welcome });
    }
    // Removed members and devices got the commit that removes them (so
    // their client can tell), then lose the connection. Removed members
    // cannot come back.
    const goneDevices = new Set(removeDevices.map((r) => `${r.user}\0${r.device}`));
    for (const s of this.sockets((a) => removes.includes(a.user) || goneDevices.has(`${a.user}\0${a.device}`))) s.close(4003, "removed");
    if (newUsers.size || removes.length) {
      if (removes.length) this.dropOrphanHooks();
      this.broadcast(this.membersFrame());
      await this.mirror();
    } else if (rotating) this.broadcast(this.membersFrame()); // nobody needs to make another one
    this.changed(false, true);
    // So the room forgets who sent this commit in time.
    await this.scheduleExpiry();
  }

  /**
   * Whether a frame of this MLS group (base64 id) belongs to the room now.
   * Known once a ReInit replaced the first group (before that, any); while
   * a ReInit waits for its new group, none (nobody may post).
   */
  private isCurrentGroup(group: string): boolean {
    if (this.metaGet("reinit")) return false;
    const gid = this.infoGet("gid");
    return !gid || gid === group;
  }

  /** A chat message over the socket (older clients; current ones use sealed()). */
  private async onApp(ws: WebSocket, att: Attachment, msg: Extract<ClientMsg, { t: "app" }>, group: string) {
    const full = await this.admit(msg.data.length, att.lang ?? "zh");
    if (full) return this.send(ws, { t: "error", id: msg.id, error: full });
    // Application messages may lag the room by APP_EPOCH_GRACE epochs;
    // older ones are bounced so the sender re-encrypts.
    const current = this.epoch;
    if (!this.isCurrentGroup(group) || msg.epoch > current || msg.epoch < current - APP_EPOCH_GRACE) {
      return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: current });
    }
    // Older clients still send over the socket. Store and forward these
    // without the sender too; only the sealed route keeps it from the
    // server altogether.
    const at = Date.now();
    const seq = this.sql
      .exec<{ seq: number }>(
        "INSERT INTO log (kind, epoch, sender, device, data, cid, at) VALUES ('app', ?, '', NULL, ?, ?, ?) RETURNING seq",
        msg.epoch, msg.data, cid(msg.id), at,
      )
      .one().seq;
    this.broadcast({ t: "msg", seq, kind: "app", epoch: msg.epoch, data: msg.data, id: cid(msg.id), at }, true);
    this.changed(true);
    await this.scheduleExpiry();
  }

  /**
   * Who may change membership: owner and admins add people and remove plain
   * members; only the owner removes admins; nobody removes the owner.
   * Devices: anyone in the group may add a new device of someone who is
   * already a member, and remove a device that its owner revoked. Removing a
   * device that is still in use needs the right to remove its user (or to be
   * that user). Returns an error message, or null if allowed.
   */
  private checkMembershipChange(
    user: string,
    role: Role,
    adds: DeviceRef[],
    removes: string[],
    removeDevices: DeviceRef[],
    owners: Map<string, { user: string; revoked: boolean }>,
    lang: Lang,
    max = MAX_CHANGES,
  ): string | null {
    if (!adds.length && !removes.length && !removeDevices.length) return null;
    if (adds.length + removes.length + removeDevices.length > max) return tr(lang, "一次改动的太多");
    const newUsers = new Set(adds.map((a) => a.user).filter((u) => !this.member(u)));
    if ((newUsers.size || removes.length) && role === "member") return tr(lang, "只有群主和管理员能加人或移人");
    for (const a of adds) {
      const d = owners.get(a.device);
      if (!d || d.user !== a.user) return tr(lang, "这台设备不属于 {user}", { user: a.user });
      if (d.revoked) return tr(lang, "这台设备已被吊销");
      if (removes.includes(a.user)) return "bad change";
    }
    for (const r of removeDevices) {
      // Checked first, also for users being removed: otherwise an entry
      // naming someone else's device under a removed user's name would
      // disconnect that device (below) without the right to remove it.
      const d = owners.get(r.device);
      if (d && d.user !== r.user) return tr(lang, "设备和用户对不上");
      if (removes.includes(r.user)) continue;
      // Revoked, or never registered (a leaf left over from before devices
      // were tracked): anyone may clean it up.
      if (!d || d.revoked || r.user === user) continue;
      const m = this.member(r.user);
      if (m && (role === "member" || m.role === "owner" || (m.role === "admin" && role !== "owner"))) return tr(lang, "不能移除别人正在使用的设备");
    }
    for (const r of removes) {
      const m = this.member(r);
      if (!m) return tr(lang, "{user} 不在群里", { user: r });
      if (m.role === "owner") return tr(lang, "不能移除群主");
      if (r === user) return tr(lang, "不能移除自己");
      if (m.role === "admin" && role !== "owner") return tr(lang, "只有群主能移除管理员");
    }
    return null;
  }

  private async setRole(ws: WebSocket, user: string, myRole: Role, msg: { id: string; user: string; role: string }) {
    const lang = this.langOf(ws);
    const target = typeof msg.user === "string" ? this.member(msg.user) : null;
    const err =
      myRole !== "owner" ? tr(lang, "只有群主能设置管理员")
      : !target ? tr(lang, "{user} 不在群里", { user: msg.user })
      : target.role === "owner" ? tr(lang, "不能更改群主")
      : msg.role !== "admin" && msg.role !== "member" ? "bad role"
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    this.sql.exec("UPDATE members SET role=? WHERE user=?", msg.role, msg.user);
    this.dropOrphanHooks();
    this.send(ws, { t: "ok", id: msg.id });
    this.broadcast(this.membersFrame());
    await this.mirror();
  }

  /** Owner only: how long this room's messages stay on the server. */
  private async setRetention(ws: WebSocket, myRole: Role, msg: { id: string; days: unknown }) {
    const lang = this.langOf(ws);
    const server = serverRetentionDays(this.env);
    const d = msg.days;
    const err =
      myRole !== "owner" ? tr(lang, "只有群主能设置消息保留时间")
      : d !== null && (!Number.isSafeInteger(d) || (d as number) < 1 || (d as number) > 3650) ? "bad days"
      : d !== null && server > 0 && (d as number) > server ? tr(lang, "这台服务器最多保留 {days} 天", { days: server })
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    if (d === null) this.sql.exec("DELETE FROM info WHERE k='retention'");
    else this.sql.exec("INSERT OR REPLACE INTO info VALUES ('retention', ?)", String(d));
    this.prune();
    this.send(ws, { t: "ok", id: msg.id });
    this.broadcast(this.retentionInfo());
    const id = this.infoGet("id");
    if (id) await this.env.DB.prepare("UPDATE rooms SET retention_days=? WHERE id=?").bind(d, id).run();
    await this.scheduleExpiry();
  }

  /**
   * Owner or admin: the disappearing-message timer, so the server deletes
   * ciphertext and attachments as soon as members' devices delete the
   * messages. The setting members follow is the encrypted one; this only
   * makes the server forget sooner. (So the server learns the timer.)
   */
  private async setVanish(ws: WebSocket, myRole: Role, msg: { id: string; seconds: unknown }) {
    const lang = this.langOf(ws);
    const s = msg.seconds;
    const err =
      myRole === "member" ? tr(lang, "只有群主和管理员能设置定时消失")
      : !Number.isSafeInteger(s) || (s as number) < 0 || (s as number) > VANISH_MAX || ((s as number) > 0 && (s as number) < 30) ? "bad seconds"
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    if (!s) this.sql.exec("DELETE FROM info WHERE k='vanish'");
    else this.sql.exec("INSERT OR REPLACE INTO info VALUES ('vanish', ?)", String(s));
    this.send(ws, { t: "ok", id: msg.id });
    this.broadcast(this.retentionInfo());
    const id = this.infoGet("id");
    if (id) await this.env.DB.prepare("UPDATE rooms SET vanish_s=? WHERE id=?").bind(s || null, id).run();
    // Older messages keep their place on members' devices (they were sent
    // without a timer), but the server's copy goes once it is older than the
    // timer too: the server forgets sooner, never later.
    await this.scheduleExpiry();
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, "bye");
    } catch {}
  }
}
