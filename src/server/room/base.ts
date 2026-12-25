// The room's storage and bookkeeping, under Room (room.ts): its tables,
// retention and expiry, the storage allowance, the WebSockets it holds, and
// telling members' Sync objects and push services that something is new.
// Room adds what the worker calls and what clients send.
import { DurableObject } from "cloudflare:workers";
import { isDeviceId } from "../devices.js";
import { sendPush, subscriptionsFor, dropSubscription } from "../push.js";
import { poke, syncStub } from "../sync.js";
import { tr } from "../lang.js";
import { hit } from "../ratelimit.js";
import { DAY, serverRetentionDays, maxAgeMs, effectiveRetention } from "../retention.js";
import type { Env } from "../env.js";
import type { Lang } from "../../shared/i18n/index.js";
import {
  type Attachment, type Member, type Role,
  BILL_STEP, MB, MIRROR_CHECK_MS, MIRROR_RETRY_MAX_MS, MIRROR_RETRY_MS, OWNER_DAY_MB, POKE_BATCH, PUSH_DELAY_MS, PUSH_GAP_MS, QUIET_GAP_MS, ROOM_MAX_MB, WORK_MAX_AGE,
} from "./protocol.js";

export abstract class RoomBase extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Clients' heartbeat (see probe() in src/client/veil.ts): answered by the
    // runtime itself, so a sleeping room is not woken (or billed) for it.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.sql = ctx.storage.sql;
    this.schema();
  }

  /** Create or upgrade this room's tables. */
  protected schema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta VALUES ('epoch', 0);
      CREATE TABLE IF NOT EXISTS info (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,          -- 'commit' | 'app' | 'hook' (a webhook notification)
        epoch INTEGER NOT NULL,      -- epoch the message was built on
        sender TEXT NOT NULL,        -- 'hook': the webhook's id
        data TEXT NOT NULL           -- base64 MLSMessage (ciphertext / signed commit)
      );
      CREATE TABLE IF NOT EXISTS welcome (user TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (
        user TEXT PRIMARY KEY,
        role TEXT NOT NULL,          -- 'owner' | 'admin' | 'member'
        joined_seq INTEGER NOT NULL, -- log entries up to here predate them
        added_at INTEGER NOT NULL
      );
      -- key packages moved to D1
      DROP TABLE IF EXISTS keypackage;
    `);
    // Added after the PoC: the sender's message id, so a client that reloads
    // mid-send can recognise its own message in the backlog.
    if (!this.sql.exec("SELECT name FROM pragma_table_info('log') WHERE name='cid'").toArray().length) {
      this.sql.exec("ALTER TABLE log ADD COLUMN cid TEXT");
    }
    // Multi-device: which device sent a message (so a user's other devices
    // can tell it apart from their own), and which device a Welcome is for.
    if (!this.sql.exec("SELECT name FROM pragma_table_info('log') WHERE name='device'").toArray().length) {
      this.sql.exec("ALTER TABLE log ADD COLUMN device TEXT");
    }
    if (!this.sql.exec("SELECT name FROM pragma_table_info('welcome') WHERE name='device'").toArray().length) {
      this.sql.exec("ALTER TABLE welcome ADD COLUMN device TEXT");
    }
    // Retention: when each entry arrived. Entries from before this column get
    // the time of the upgrade, so they expire one retention period later.
    if (!this.sql.exec("SELECT name FROM pragma_table_info('log') WHERE name='at'").toArray().length) {
      this.sql.exec("ALTER TABLE log ADD COLUMN at INTEGER");
      this.sql.exec("UPDATE log SET at=?", Date.now());
    }
    // Membership changes the room accepted with each commit (JSON). The
    // commit itself is encrypted, so members check that it changes no more
    // than this (checkCommit in veil.ts); NULL for commits from before.
    if (!this.sql.exec("SELECT name FROM pragma_table_info('log') WHERE name='changes'").toArray().length) {
      this.sql.exec("ALTER TABLE log ADD COLUMN changes TEXT");
    }
    // Sealed sender: send tokens per epoch (SHA-256 of the token, hex).
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS send_tokens (epoch INTEGER PRIMARY KEY, hash TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS log_app_at ON log(kind, at);
      INSERT OR IGNORE INTO meta VALUES ('pruned', 0);
      INSERT OR IGNORE INTO meta VALUES ('sealed', 0);
      -- Push notifications: when each device was last pushed for this room.
      CREATE TABLE IF NOT EXISTS push_sent (device TEXT PRIMARY KEY, at INTEGER NOT NULL);
      -- One MLS Welcome covers every device a commit adds: stored once, by
      -- the commit's seq. welcome rows then say who it is for (data '').
      CREATE TABLE IF NOT EXISTS welcome_data (seq INTEGER PRIMARY KEY, data TEXT NOT NULL);
      -- Something waits for a member to commit it: a member's devices changed
      -- (admins 0: any member may), or someone agreed to join (admins 1: the
      -- owner or an admin adds them). Devices that are not connected to this
      -- room learn it from head() and from their Sync object.
      CREATE TABLE IF NOT EXISTS work (user TEXT NOT NULL, admins INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user, admins));
      -- Webhooks (shared/hook.ts): who may deliver notifications. The room
      -- has the SHA-256 of each delivery token; never the token, the key
      -- that encrypts the notifications, or the webhook's name. by: the
      -- owner or admin who added it, so that it stops working when they are
      -- no longer one (empty: added before the room kept this).
      CREATE TABLE IF NOT EXISTS hooks (id TEXT PRIMARY KEY, hash TEXT NOT NULL, at INTEGER NOT NULL);
      -- Ids of webhooks the room stopped taking notifications for. An id
      -- is not given out twice: members' devices keep the key of a webhook
      -- they knew, so a new delivery token under an old id would let its
      -- holder post in that webhook's name without anyone being told.
      CREATE TABLE IF NOT EXISTS hooks_gone (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      -- What webhooks delivered today (bytes), and when "today" started.
      INSERT OR IGNORE INTO meta VALUES ('hook_day', 0);
      INSERT OR IGNORE INTO meta VALUES ('hook_bytes', 0);
      INSERT OR IGNORE INTO meta VALUES ('quiet_poked', 0);
      INSERT OR IGNORE INTO meta VALUES ('quiet_due', 0);
      -- D1's copy of the member list (mirror()): when to try again after a
      -- failure (0: it is current), failures in a row, last compared.
      INSERT OR IGNORE INTO meta VALUES ('mirror_due', 0);
      INSERT OR IGNORE INTO meta VALUES ('mirror_fails', 0);
      INSERT OR IGNORE INTO meta VALUES ('mirror_checked', 0);
      -- What else D1 is still to be told about people a commit added
      -- (removed 0) or removed (1); goes with the next copy.
      CREATE TABLE IF NOT EXISTS mirror_people (user TEXT PRIMARY KEY, removed INTEGER NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    if (!this.sql.exec("SELECT name FROM pragma_table_info('hooks') WHERE name='by'").toArray().length) {
      this.sql.exec("ALTER TABLE hooks ADD COLUMN by TEXT NOT NULL DEFAULT ''");
    }
    // Before sealed sender, chat messages were stored with their sender.
    // Forget it: nobody needs it (members read the sender from MLS).
    if (!this.metaGet("sealed")) {
      this.sql.exec("UPDATE log SET sender='', device=NULL WHERE kind='app'");
      this.sql.exec("UPDATE meta SET v=1 WHERE k='sealed'");
    }
  }

  protected metaGet(k: string): number {
    return this.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k=?", k).toArray()[0]?.v ?? 0;
  }

  protected infoGet(k: string): string | undefined {
    return this.sql.exec<{ v: string }>("SELECT v FROM info WHERE k=?", k).toArray()[0]?.v;
  }

  /** The owner's choice for this room, or null for the server default. */
  protected roomRetention(): number | null {
    const v = this.infoGet("retention");
    return v === undefined ? null : Number(v);
  }

  protected retentionDays(): number {
    return effectiveRetention(serverRetentionDays(this.env), this.roomRetention());
  }

  protected retentionInfo() {
    return { t: "retention", days: this.retentionDays(), room: this.roomRetention(), server: serverRetentionDays(this.env), vanish: this.vanish() };
  }

  /** Disappearing-message timer (seconds, 0 = off), as the owner or an admin told the room. */
  protected vanish(): number {
    return Number(this.infoGet("vanish") ?? 0) || 0;
  }

  protected maxAge(): number {
    return maxAgeMs(this.retentionDays(), this.vanish());
  }

  /**
   * After how long the room forgets who sent a commit (account and device;
   * docs/metadata.md, A): the room's retention, or 30 days where messages
   * are kept forever. Members' clients use it to recognise their own commits
   * and to check that the device that sent a commit also signed it; after
   * this, they read the committer from MLS only.
   */
  protected commitIdentityAge(): number {
    return (this.retentionDays() || 30) * DAY;
  }

  /**
   * Delete chat messages and notifications older than the retention period. Commits stay (see
   * docs/metadata.md), but who sent them is forgotten after commitIdentityAge().
   */
  protected prune(now = Date.now()) {
    this.sql.exec("UPDATE log SET sender='', device=NULL WHERE kind='commit' AND sender != '' AND at < ?", now - this.commitIdentityAge());
    const age = this.maxAge();
    if (!age) return;
    const cutoff = now - age;
    const max = this.sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM log WHERE kind IN ('app','hook') AND at < ?", cutoff).one().m;
    if (max === null) return;
    this.sql.exec("DELETE FROM log WHERE kind IN ('app','hook') AND at < ?", cutoff);
    if (max > this.metaGet("pruned")) this.sql.exec("UPDATE meta SET v=? WHERE k='pruned'", max);
  }

  /**
   * With disappearing messages on, this room's attachments go when its
   * messages do (the daily cron would be far too late).
   */
  protected async pruneFiles(now = Date.now()) {
    const v = this.vanish();
    const id = this.infoGet("id");
    if (!v || !id) return 0;
    const rows = await this.env.DB.prepare("SELECT id FROM files WHERE room=? AND created_at < ? LIMIT 500")
      .bind(id, now - v * 1000)
      .all<{ id: string }>();
    if (!rows.results.length) return 0;
    await this.env.FILES.delete(rows.results.map((r) => `${id}/${r.id}`));
    await this.env.DB.batch(rows.results.map((r) => this.env.DB.prepare("DELETE FROM files WHERE id=?").bind(r.id)));
    return rows.results.length;
  }

  /** Make sure an alarm fires when the oldest message expires. */
  protected async scheduleExpiry() {
    const age = this.maxAge();
    const oldest = age ? this.sql.exec<{ a: number | null }>("SELECT MIN(at) AS a FROM log WHERE kind IN ('app','hook')").one().a : null;
    // Commits whose sender is still on record.
    const named = this.sql.exec<{ a: number | null }>("SELECT MIN(at) AS a FROM log WHERE kind='commit' AND sender != ''").one().a;
    // A quiet entry that members' Sync objects have not been told about yet.
    const quiet = this.metaGet("quiet_due") || null;
    // D1's copy of the member list is behind (mirror()).
    const mirror = this.metaGet("mirror_due") || null;
    const dues = [oldest === null ? null : oldest + age, named === null ? null : named + this.commitIdentityAge(), quiet, mirror].filter((x): x is number => x !== null);
    if (!dues.length) return;
    const due = Math.max(Math.min(...dues), Date.now() + 1000);
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > due) await this.ctx.storage.setAlarm(due);
  }

  /**
   * Bytes taken in since the last step billed to the owner. In memory: what
   * is left over is lost when the room sleeps. So it starts anywhere within
   * a step, and on average as much is billed as came in, however small and
   * far apart the messages are.
   */
  protected unbilled = Math.random() * BILL_STEP;

  /** The owner's daily allowance ran out: refuse new ciphertext until then. */
  protected pausedUntil = 0;

  /** Tests only (VEIL_DEBUG): caps for this room, MB (page: bytes of a backlog page; mirrorFails: how many copies to D1 fail; slow: ms admit() takes). */
  protected testLimits = { max: 0, day: 0, hook: 0, page: 0, mirrorFails: 0, slow: 0 };

  /**
   * May the room store `bytes` more of ciphertext? Checks this room's size
   * and the owner's daily allowance. Returns an error message, or null.
   */
  protected async admit(bytes: number, lang: Lang): Promise<string | null> {
    if (this.testLimits.slow) await new Promise((r) => setTimeout(r, this.testLimits.slow));
    const max = (this.testLimits.max || Number(this.env.ROOM_MAX_MB) || ROOM_MAX_MB) * MB;
    if (this.ctx.storage.sql.databaseSize + bytes > max) return tr(lang, "这个群的存储空间满了，请等旧消息过期，或让群主缩短消息保存时间");
    if (Date.now() < this.pausedUntil) return tr(lang, "这个群主名下的群今天收发的数据太多了，请明天再试");
    this.unbilled += bytes;
    if (this.unbilled < BILL_STEP) return null;
    const steps = Math.floor(this.unbilled / BILL_STEP);
    this.unbilled -= steps * BILL_STEP;
    const owner = this.memberList().find((m) => m.role === "owner")?.user ?? `room:${this.infoGet("id") ?? ""}`;
    const perDay = this.testLimits.day || Number(this.env.OWNER_DAY_MB) || OWNER_DAY_MB;
    const wait = await hit(this.env.DB, `store:${owner}`, { max: Math.ceil((perDay * MB) / BILL_STEP), windowMs: DAY }, steps);
    if (wait === null) return null;
    this.pausedUntil = Date.now() + wait;
    return tr(lang, "这个群主名下的群今天收发的数据太多了，请明天再试");
  }

  protected announceQueued = false;

  protected loudQueued = false;

  /**
   * A new entry is in the log. Devices connected here already have it. For
   * the others, a moment later (so a burst is one round):
   *
   *  - every member's Sync object is told "this room is at seq N" (sync.ts),
   *    so their devices that keep no connection to this room (lazy.ts on the
   *    client) connect, catch up and leave again;
   *  - for a chat message (`loud`), devices that are not in front of anyone
   *    get a push notification.
   *
   * Entries nobody is notified about (read receipts, names, settings) are
   * announced at once only if none was in the last QUIET_GAP_MS; otherwise
   * the alarm does it when that time is up. Commits are not held back
   * (`soon`): a device may be waiting for the Welcome that came with one.
   */
  protected changed(loud: boolean, soon = loud) {
    if (loud) this.loudQueued = true;
    if (!soon && !this.announceQueued) {
      const now = Date.now();
      const last = this.metaGet("quiet_poked");
      if (now - last < QUIET_GAP_MS) {
        // scheduleExpiry() (every caller runs it next) sets the alarm.
        if (!this.metaGet("quiet_due")) this.sql.exec("UPDATE meta SET v=? WHERE k='quiet_due'", last + QUIET_GAP_MS);
        return;
      }
    }
    if (this.announceQueued) return;
    this.announceQueued = true;
    const run = new Promise((r) => setTimeout(r, PUSH_DELAY_MS))
      .then(() => {
        this.announceQueued = false;
        const loud = this.loudQueued;
        this.loudQueued = false;
        return this.announce(loud);
      })
      .catch((e) => console.error("announce", e))
      .finally(() => (this.announceQueued = false));
    this.ctx.waitUntil(run);
  }

  /** Tell members' Sync objects where the log is now, then push (for a chat message). */
  protected async announce(loud: boolean) {
    const id = this.infoGet("id");
    if (!id) return;
    this.sql.exec("UPDATE meta SET v=? WHERE k='quiet_poked'", Date.now());
    this.sql.exec("UPDATE meta SET v=0 WHERE k='quiet_due'");
    const seq = this.sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM log").one().m ?? 0;
    const present = await this.tellSync(this.memberList().map((m) => m.user), (stub, here) => stub.room(id, seq, loud, here));
    if (loud) await this.pushNow(id, present);
  }

  /**
   * Call the Sync object of each of these users, with the user's devices
   * that are connected here (they need no telling). Returns the devices the
   * Sync objects say are in front of someone right now.
   */
  protected async tellSync(users: string[], call: (stub: ReturnType<typeof syncStub>, here: string[]) => Promise<string[]>): Promise<Set<string>> {
    const here = new Map<string, string[]>();
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      here.set(a.user, [...(here.get(a.user) ?? []), a.device]);
    }
    const present = new Set<string>();
    for (let i = 0; i < users.length; i += POKE_BATCH) {
      await Promise.all(
        users.slice(i, i + POKE_BATCH).map((u) =>
          call(syncStub(this.env, u), here.get(u) ?? [])
            .then((p) => p.forEach((d) => present.add(d)))
            .catch((e) => console.log(`sync room: ${(e as Error)?.message ?? e}`)),
        ),
      );
    }
    return present;
  }

  /**
   * Someone posted a chat message: send a push to members' devices that are
   * not in front of anyone: no page open, or the page is in the background.
   * A page is "here" when it is connected to this room and not away, or when
   * its user's Sync object says so (`present`; devices that only connect to
   * the rooms they have open). The push carries only this room's id,
   * encrypted to the device (push.ts); a device that was pushed is left
   * alone for PUSH_GAP_MS unless it comes back in between. The server does
   * not know who sent the message (sealed sender), so the sender's own
   * other devices are notified too, if they are away.
   */
  protected async pushNow(id: string, present: Set<string>) {
    const users = this.memberList().map((m) => m.user);
    const here = new Set(this.sockets((a) => !a.away).map((ws) => (ws.deserializeAttachment() as Attachment).device));
    const subs = (await subscriptionsFor(this.env.DB, users, id)).filter((s) => !here.has(s.device) && !present.has(s.device));
    const now = Date.now();
    const due = subs.filter((s) => {
      const last = this.sql.exec<{ at: number }>("SELECT at FROM push_sent WHERE device=?", s.device).toArray()[0]?.at;
      return !last || now - last >= PUSH_GAP_MS;
    });
    for (const s of due) this.sql.exec("INSERT OR REPLACE INTO push_sent VALUES (?, ?)", s.device, now);
    await Promise.all(
      due.map((s) =>
        sendPush(this.env, s, id)
          .then(async (ok) => {
            if (!ok) await dropSubscription(this.env.DB, s.device);
          })
          .catch((e) => console.warn("push send", e)),
      ),
    );
  }

  protected workFor(role: Role): number {
    return (
      this.sql
        .exec<{ m: number | null }>("SELECT MAX(at) AS m FROM work WHERE at > ? AND (admins = 0 OR ?)", Date.now() - WORK_MAX_AGE, role === "member" ? 0 : 1)
        .one().m ?? 0
    );
  }

  /**
   * Something needs a commit from a member (see the work table), and maybe
   * none of those who could make it is connected. Note it, and tell the Sync
   * objects of `users`; their devices connect and do it (one commit wins,
   * the others find nothing left to do).
   */
  protected async needsWork(about: string, admins: boolean, users: string[]) {
    const id = this.infoGet("id");
    if (!id) return;
    this.sql.exec("DELETE FROM work WHERE at <= ?", Date.now() - WORK_MAX_AGE);
    this.sql.exec("INSERT OR REPLACE INTO work VALUES (?, ?, ?)", about, admins ? 1 : 0, Date.now());
    await this.tellSync([...new Set(users)], (stub, here) => stub.work(id, about, here));
  }

  protected managers(): string[] {
    return this.memberList().filter((m) => m.role !== "member").map((m) => m.user);
  }

  get epoch(): number {
    return this.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k='epoch'").one().v;
  }

  protected member(user: string): { role: Role; joined_seq: number } | undefined {
    return this.sql.exec<{ role: Role; joined_seq: number }>("SELECT role, joined_seq FROM members WHERE user=?", user).toArray()[0];
  }

  /** The member list as connected devices get it, with the ids of the webhooks the room still takes notifications for. */
  protected membersFrame() {
    return {
      t: "members" as const,
      members: this.memberList(),
      hooks: this.sql.exec<{ id: string }>("SELECT id FROM hooks ORDER BY at, id").toArray().map((h) => h.id),
      // The room waits for a commit that starts a new epoch (room.ts locked()).
      ...(this.metaGet("rotate") ? { rotate: true as const } : {}),
    };
  }

  /**
   * A webhook lives as long as whoever added it may manage webhooks: its
   * configuration (the delivery token) is in their hands, so when they are
   * removed, leave or stop being an admin, the room stops taking its
   * notifications. Call after the member list changed, before telling
   * devices (membersFrame).
   */
  protected dropOrphanHooks() {
    this.dropHooks("by != '' AND by NOT IN (SELECT user FROM members WHERE role IN ('owner', 'admin'))");
  }

  /**
   * Stop taking notifications for the webhooks that match, and remember
   * their ids as used (see hooks_gone). The newest thousand are kept: by the
   * time an id falls off, every device has long marked its webhook deleted.
   */
  protected dropHooks(where: string, ...args: (string | number)[]) {
    this.sql.exec(`INSERT OR REPLACE INTO hooks_gone (id, at) SELECT id, ? FROM hooks WHERE ${where}`, Date.now(), ...args);
    this.sql.exec(`DELETE FROM hooks WHERE ${where}`, ...args);
    this.sql.exec("DELETE FROM hooks_gone WHERE id NOT IN (SELECT id FROM hooks_gone ORDER BY at DESC, id LIMIT 1000)");
  }

  protected memberList(): Member[] {
    return this.sql.exec<{ user: string; role: Role }>("SELECT user, role FROM members ORDER BY added_at, user").toArray();
  }

  /**
   * Copy the member list to D1 so users can list their rooms, and tell
   * whoever was added, removed or got a new role that their list changed
   * (sync.ts). Never throws: the room's own list is what counts, and if D1
   * does not answer, the alarm tries again (or the next device to connect).
   */
  protected mirror(): Promise<void> {
    // Due from now, so that being cut off half way is made up for too.
    this.sql.exec("UPDATE meta SET v=? WHERE k='mirror_due'", Date.now() + MIRROR_RETRY_MS);
    this.mirrorAgain = true;
    return (this.mirroring ??= this.runMirror());
  }

  /** A copy to D1 is under way: one at a time, so that an older list never lands after a newer one. */
  private mirroring: Promise<void> | undefined;

  private mirrorAgain = false;

  private async runMirror() {
    while (this.mirrorAgain) {
      this.mirrorAgain = false;
      try {
        await this.copyMembers();
      } catch (e) {
        if (this.mirrorAgain) continue; // changed meanwhile: try with the new list at once
        const fails = this.metaGet("mirror_fails") + 1;
        console.error(`mirror (failed ${fails} in a row)`, e);
        this.sql.exec("UPDATE meta SET v=? WHERE k='mirror_fails'", fails);
        this.sql.exec("UPDATE meta SET v=? WHERE k='mirror_due'", Date.now() + Math.min(MIRROR_RETRY_MS * 2 ** (fails - 1), MIRROR_RETRY_MAX_MS));
        this.mirroring = undefined;
        return this.scheduleExpiry();
      }
    }
    this.sql.exec("UPDATE meta SET v=0 WHERE k IN ('mirror_due', 'mirror_fails')");
    this.mirroring = undefined;
  }

  private async copyMembers() {
    const id = this.infoGet("id");
    if (!id) return;
    if (this.testLimits.mirrorFails > 0) {
      this.testLimits.mirrorFails--;
      throw new Error("test: D1 is not answering");
    }
    const rows = this.sql.exec<{ user: string; role: string; added_at: number }>("SELECT user, role, added_at FROM members").toArray();
    const people = this.sql.exec<{ user: string; removed: number; by: string; at: number }>("SELECT user, removed, by, at FROM mirror_people").toArray();
    const db = this.env.DB;
    const [before] = await db.batch<{ user: string; role: string }>([
      db.prepare("SELECT user, role FROM room_members WHERE room=?").bind(id),
      db.prepare("DELETE FROM room_members WHERE room=?").bind(id),
      ...rows.map((r) => db.prepare("INSERT INTO room_members (room, user, role, added_at) VALUES (?, ?, ?, ?)").bind(id, r.user, r.role, r.added_at)),
      // Not over an invitation made since (this may be a later attempt).
      ...people.map((p) =>
        p.removed
          ? // Someone who was removed does not come back by opening an invite
            // link: an owner or admin invites them again (consent.ts, links.ts).
            db.prepare(
              `INSERT INTO room_invites (room, user, by, status, created_at) VALUES (?, ?, ?, 'removed', ?)
               ON CONFLICT(room, user) DO UPDATE SET by=excluded.by, status='removed', created_at=excluded.created_at
               WHERE room_invites.created_at <= excluded.created_at`,
            ).bind(id, p.user, p.by, p.at)
          : // Their invitations to this room are done with.
            db.prepare("DELETE FROM room_invites WHERE room=? AND user=? AND created_at <= ?").bind(id, p.user, p.at),
      ),
    ]);
    for (const p of people) this.sql.exec("DELETE FROM mirror_people WHERE user=? AND at=?", p.user, p.at);
    this.sql.exec("UPDATE meta SET v=? WHERE k='mirror_checked'", Date.now());
    const was = new Map(before.results.map((r) => [r.user, r.role]));
    const changed = rows.filter((r) => was.get(r.user) !== r.role).map((r) => r.user);
    for (const u of was.keys()) if (!rows.some((r) => r.user === u)) changed.push(u);
    if (changed.length) await poke(this.env, changed, "rooms");
  }

  /**
   * A device connected. If a copy to D1 failed, try again now; and now and
   * then compare the two lists: D1's can be from a backup (docs/backup.md).
   */
  protected async checkMirror() {
    if (this.metaGet("mirror_due")) return this.mirror();
    const now = Date.now();
    const id = this.infoGet("id");
    if (!id || now - this.metaGet("mirror_checked") < MIRROR_CHECK_MS) return;
    this.sql.exec("UPDATE meta SET v=? WHERE k='mirror_checked'", now);
    const copy = await this.env.DB.prepare("SELECT m.user, m.role FROM rooms r LEFT JOIN room_members m ON m.room = r.id WHERE r.id=?").bind(id).all<{ user: string | null; role: string }>();
    if (!copy.results.length) return; // D1 does not know this room at all
    const there = new Map(copy.results.filter((r) => r.user !== null).map((r) => [r.user, r.role]));
    const here = this.memberList();
    if (here.length !== there.size || here.some((m) => there.get(m.user) !== m.role)) await this.mirror();
  }

  protected langOf(ws: WebSocket): Lang {
    return (ws.deserializeAttachment() as Attachment | null)?.lang ?? "zh";
  }

  protected send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* socket already gone */
    }
  }

  protected sockets(filter?: (a: Attachment) => boolean): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      const a = ws.deserializeAttachment() as Attachment | null;
      return !!a?.ready && (!filter || filter(a));
    });
  }

  /** `entry`: a new log entry, which a device still reading its backlog gets as part of that, in order. */
  protected broadcast(msg: unknown, entry = false) {
    const s = JSON.stringify(msg);
    for (const ws of this.sockets(entry ? (a) => !a.paging : undefined)) {
      try {
        ws.send(s);
      } catch {}
    }
  }

  /** Who owns these devices, and are they revoked (D1). */
  protected async deviceOwners(ids: string[]): Promise<Map<string, { user: string; revoked: boolean }>> {
    const out = new Map<string, { user: string; revoked: boolean }>();
    const uniq = [...new Set(ids)].filter(isDeviceId);
    for (let i = 0; i < uniq.length; i += 50) {
      const part = uniq.slice(i, i + 50);
      const rows = await this.env.DB.prepare(`SELECT id, user, revoked_at FROM devices WHERE id IN (${part.map(() => "?").join(",")})`)
        .bind(...part)
        .all<{ id: string; user: string; revoked_at: number | null }>();
      for (const r of rows.results) out.set(r.id, { user: r.user, revoked: !!r.revoked_at });
    }
    return out;
  }
}
