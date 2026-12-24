// Veil client for one room: one MLS group, talking to the room's Durable
// Object over a WebSocket. Runs unchanged in browsers and Node 22+.
// Several rooms share one VeilDevice (device.ts): key packages, the device's
// MLS signature key and the pinned directory belong to the device.
//
// Multi-device: every device of every member is its own leaf in the MLS
// group. Adding someone adds all their devices. When a member gets a new
// device (or revokes one), the room tells everyone, and members' clients add
// the new device (or remove the revoked one) with an ordinary commit; see
// syncDevices(). A device only reads what was sent after it joined.
//
// Group state, the read position and the plaintext history are saved to the
// device's store after every change, so a reload picks up where it left off
// (and our own messages, which MLS does not let us decrypt, stay readable).
//
// The class holds the operations the interface calls; the room's state is
// in clientFields.ts, which it extends. The machinery behind them lives
// beside it, as functions that take the client: socket.ts (connection), incoming.ts (what arrives), apply.ts
// (what each payload changes), sealed.ts (sending), membership.ts (commits,
// devices), persist.ts (what is saved), compose.ts (what members send),
// lists.ts (pins, to-dos, webhooks), people.ts (adding and removing people,
// telling newcomers) and timeline.ts (disappearing messages, history from
// another device). Members those files use are not
// `private` but marked @internal: they are not for the interface.
import { type ClientState, type MlsContext, decode, encode, clientStateEncoder, clientStateDecoder, zeroOutUint8Array } from "ts-mls";
import { toB64 } from "../shared/b64.js";
import { PQ_CIPHERSUITE, SUITE_ID } from "./device.js";
import { type FileRef, type VoiceInfo } from "./files.js";
import { type AvatarRef } from "../shared/avatar.js";
import type { HistoryHook, HistoryProfile } from "./history.js";
import { type SavedDraft, PIN_TEXT_MAX } from "./saved.js";

export { CIPHERSUITE, PQ_CIPHERSUITE, SUITE_ID, VeilDevice, HttpError, DeviceRevokedError } from "./device.js";
export type { FileRef, VoiceInfo } from "./files.js";
export type { Quote } from "../shared/chat.js";
export type { Saved } from "./saved.js";
export type { Task } from "../shared/tasks.js";
import { sortTasks, type Task } from "../shared/tasks.js";
import { type Hook } from "../shared/hook.js";
export type { Hook, HookLevel, HookNote } from "../shared/hook.js";
import { $t } from "../shared/i18n/index.js";

export * from "./messages.js";
export { checkCommit, type CommitChanges } from "./commit.js";
export { SyncSocket, type SyncEvent, type SyncHandlers } from "./sync.js";
export { LazyRooms, type LazyOptions } from "./lazy.js";
import { type AiMeta, type ChatMessage, type Leaf, type OutgoingItem, type Payload, type Role, type TeamAi, cleanEditWindow, cleanTeamAi, cleanTimer } from "./messages.js";
import { type Forwarded, type Poll } from "../shared/poll.js";
export * from "../shared/poll.js";
import { leavesOf } from "./commit.js";
import { type LoadedRoom } from "./persist.js";
import * as older from "./older.js";
export { loadRooms, type LoadedRoom } from "./persist.js";
import * as socket from "./socket.js";
import * as sealed from "./sealed.js";
import * as membership from "./membership.js";
import * as upgrade from "./upgrade.js";
import * as timeline from "./timeline.js";
import * as compose from "./compose.js";
import * as lists from "./lists.js";
import * as people from "./people.js";
import * as roster from "./roster.js";
import * as admit from "./admit.js";
import * as persist from "./persist.js";
import { ClientFields } from "./clientFields.js";
import { type Built } from "./membership.js";

export type { VeilClientOptions, Retention } from "./clientFields.js";

export class VeilClient extends ClientFields {
  private queue: Promise<unknown> = Promise.resolve();
  private leafCache?: { state: ClientState; leaves: Leaf[] };


  get epoch(): number {
    return this.state ? Number(this.state.groupContext.epoch) : -1;
  }

  /** The group's MLS cipher suite id (SUITE_ID), or undefined before joining. */
  get suite(): number | undefined {
    return this.state?.groupContext.cipherSuite;
  }

  /** Whether the group's key exchange is post-quantum (X-Wing). */
  get postQuantum(): boolean {
    return this.suite === SUITE_ID[PQ_CIPHERSUITE];
  }

  /** MLS context for this group's suite. */
  get ctx(): MlsContext {
    return this.device.ctxFor(this.suite);
  }

  /** Hash that all members must agree on after each commit. */
  get fingerprint(): string {
    if (!this.state) return "";
    return toB64(this.state.groupContext.confirmedTranscriptHash).slice(0, 16);
  }

  /** Devices in the MLS group (what our keys actually encrypt to). */
  get leaves(): Leaf[] {
    if (!this.state) return [];
    if (this.leafCache?.state !== this.state) this.leafCache = { state: this.state, leaves: leavesOf(this.state) };
    return this.leafCache.leaves;
  }

  /** Members according to the MLS group: users with at least one device in it. */
  get members(): string[] {
    return [...new Set(this.leaves.map((l) => l.user))];
  }

  /** How many of `user`'s devices are in the group. */
  deviceCount(user: string): number {
    return this.leaves.filter((l) => l.user === user).length;
  }

  get role(): Role | undefined {
    return this.roles.get(this.name);
  }

  /** We were added to an existing group (so earlier messages are not ours to read). */
  get joinedLater(): boolean {
    return this.joinSeq > 0;
  }

  /** The group is being moved to the post-quantum suite: messages wait until it is done (upgrade.ts). */
  get upgrading(): boolean {
    return upgrade.suspended(this);
  }

  get canManage(): boolean {
    return this.role === "owner" || this.role === "admin";
  }

  /** Messages and files we sent that the server has not confirmed yet. */
  get outbox(): OutgoingItem[] {
    const out: OutgoingItem[] = [];
    for (const { payload: p } of this.pendingApp.values()) {
      if (p.type === "text") out.push({ kind: "text", text: p.text });
      else if (p.type === "file") out.push({ kind: "file", text: p.file.name });
      else if (p.type === "ai") out.push({ kind: "ai", text: p.text });
    }
    for (const name of this.uploading.values()) out.push({ kind: "file", text: name, uploading: true });
    return out;
  }

  /**
   * Load saved state and history for this room (and set up the device if this
   * client owns it). `loaded`: both already read from the store, as the web
   * app does for every room at once when it starts (see loadRooms()).
   */
  async init(loaded?: LoadedRoom) {
    return persist.initRoom(this, loaded);
  }

  // ---- older history (older.ts) ---------------------------------------------------

  /** Older messages are still in the store, not read yet. */
  get hasOlder(): boolean {
    return this.older.length > 0;
  }

  /** Read the next page of older messages into `messages`. Returns how many came in. */
  loadOlder(n?: number): Promise<number> {
    return older.loadOlder(this, n);
  }

  /** Read back as far as message `id` (if it is an older one), and everything after it. */
  loadBack(id: string): Promise<number> {
    return older.loadBack(this, id);
  }

  /** Read the whole history into `messages` (search, the room's files). */
  loadAll(): Promise<number> {
    return older.loadAll(this);
  }

  /** The message is on this device, read into `messages` or not yet. */
  has(id: string): boolean {
    return older.stored(this, id);
  }

  /** This device's copy of a message: in `messages`, or an older pinned one read for a look. */
  peek(id: string): ChatMessage | undefined {
    return this.messages.find((m) => m.id === id) ?? this.peeked.get(id);
  }

  // ---- disappearing messages ----------------------------------------------------

  /** @internal Make sure the next message to disappear does so on time (timeline.ts). */
  scheduleSweep() {
    timeline.scheduleSweep(this);
  }

  /**
   * Delete every message whose time is up: from the timeline, from the
   * pending writes and from the device's store. Returns how many went.
   */
  sweep(now = Date.now()): number {
    return timeline.sweep(this, now);
  }

  /**
   * Owner or admin: turn disappearing messages on (seconds) or off (0). The
   * server is told too, so it deletes the ciphertext as soon; the setting
   * that clients follow is the encrypted one.
   */
  async setTimer(seconds: number): Promise<void> {
    if (!this.canManage) throw new Error($t("只有群主和管理员能设置定时消失"));
    const s = cleanTimer(seconds);
    await this.op({ t: "vanish", seconds: s });
    await this.post({ type: "timer", seconds: s, ts: Date.now() });
  }

  /**
   * Merge history that another of our devices sent (history.ts): messages
   * from before this device joined, which MLS could never give it. Messages
   * we already have are skipped; the other device's own notes only fill the
   * time before our first message. Returns how many were added.
   */
  async importHistory(msgs: ChatMessage[], name: string, fromLabel: string, profiles: HistoryProfile[] = [], avatar?: AvatarRef, hooks: HistoryHook[] = []): Promise<number> {
    return timeline.importHistory(this, msgs, name, fromLabel, profiles, avatar, hooks);
  }

  // ---- persistence ------------------------------------------------------------

  /** @internal */
  saving = Promise.resolve();
  /** @internal */
  unsaved: ChatMessage[] = [];
  /** @internal */
  saveQueued = false;

  /** @internal Save state + read position together, after the current step finishes. */
  save() {
    return persist.saveRoom(this);
  }

  /** Resolves once everything changed so far is on disk. */
  async flush() {
    await this.idle();
    await this.saving;
  }

  // ---- connection -------------------------------------------------------------

  /** @internal */
  api(path: string) {
    return `${this.device.baseUrl}/api/rooms/${encodeURIComponent(this.room)}${path}`;
  }

  /** Open the room's socket; resolves once the backlog is in. */
  connect(): Promise<void> {
    return socket.connect(this);
  }

  /** Whether the room's socket is meant to be open (connected, connecting or about to reconnect). */
  get open(): boolean {
    return this.wantOpen;
  }

  /**
   * @internal Before anything is sent: a room that is not connected (lazy.ts
   * leaves most of them so) connects and catches up first. Sending from an
   * old epoch would only be bounced.
   */
  ready(): Promise<void> {
    if (this.connected || !this.autoReconnect || this.removed) return Promise.resolve();
    return this.connect().catch(() => {
      throw new Error($t("没有连上服务器"));
    });
  }

  /** @internal Encrypt a payload and send it to the group, connecting first if need be. */
  post(payload: Payload, tries = 0): Promise<void> {
    return this.ready().then(() => this.enqueue(() => this.sendAppNow(payload, tries)));
  }

  /**
   * Something is under way that needs the connection: a send or commit not
   * confirmed yet, an upload, a device sync about to run. (lazy.ts does not
   * disconnect a room while this is true.)
   */
  get busy(): boolean {
    return (
      this.pending.size > 0 || this.pendingApp.size > 0 || this.uploading.size > 0 || this.pendingOps.size > 0 || this.addingAccepted.size > 0 ||
      !!this.opening || !!this.syncTimer || !!this.syncing || !!this.profileTimer || !!this.takeoverTimer || this.upgrading
    );
  }

  /**
   * The page is in front again, or the network is back: reconnect now, or
   * check that the socket that looks open is alive (socket.ts).
   */
  resume() {
    socket.resume(this);
  }

  disconnect() {
    return socket.disconnect(this);
  }

  /** Wait until everything received so far has been processed. */
  idle(): Promise<unknown> {
    return this.enqueue(async () => {});
  }

  /** @internal */
  fail(e: unknown) {
    this.errors.push(e);
    this.log(`[${this.name}/${this.room}] ERROR`, e);
  }

  /** @internal */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => {});
    return p;
  }

  /** @internal */
  send(obj: unknown) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error($t("没有连上服务器"));
    this.ws.send(JSON.stringify(obj));
  }

  /** @internal */
  markRemoved() {
    if (this.removed) return;
    this.removed = true;
    this.wantOpen = false;
    this.log(`[${this.name}] was removed from ${this.room}`);
    this.save();
  }

  // ---- used by incoming.ts and apply.ts --------------------------------------------

  /** @internal */
  system(seq: number, n: number, text: string) {
    this.push({ id: `${seq}.${n}`, seq, kind: "system", sender: "", text, epoch: this.epoch, ts: Date.now() });
  }

  /**
   * Forward secrecy: zero keys once used. ts-mls states are immutable and
   * share buffers, so while one of our commits is in flight (its new state
   * was derived from an older state) we must not zero anything the pending
   * state may still reference. Found in this PoC: zeroing here breaks
   * decryption of previous-epoch messages after our commit is accepted.
   * @internal
   */
  wipe(keys: Uint8Array[]) {
    if (this.pending.size > 0) this.deferredWipe.push(...keys);
    else keys.forEach(zeroOutUint8Array);
  }

  /** @internal */
  push(m: ChatMessage) {
    if (this.messages.some((x) => x.id === m.id)) return;
    this.messages.push(m);
    this.unsaved.push(m);
    if (m.expiresAt !== undefined) this.timed = true;
    this.save();
    if (m.expiresAt !== undefined && m.expiresAt < this.sweepDue) timeline.scheduleSweep(this);
    this.onMessage?.(m);
  }

  // ---- outgoing ------------------------------------------------------------

  /** @internal Encrypt a payload and send it to the group now (sealed.ts). Call through enqueue(). */
  sendAppNow(payload: Payload, tries = 0): Promise<void> {
    return sealed.sendAppNow(this, payload, tries);
  }

  /** Start the MLS group for a room we just created on the server (we are its only member). `only`: a one-to-one chat, and whom it is for (roster.ts). */
  createGroup(groupName: string, only: string[] | null = null) {
    return membership.startGroup(this, groupName, only);
  }

  /** The server says this room is a one-to-one chat with `peer` (null: a group). Believed only as far as the group bears it out. */
  settlePair(peer: string | null | undefined) {
    roster.settlePair(this, peer);
  }

  /** I open the one-to-one chat with `peer` in this room: throws if the room is for others. */
  claimPair(peer: string) {
    roster.claimPair(this, peer);
  }

  /** Go into the group in `successor`: the person looked at who is in it (upgrade.ts). */
  rejoin(): Promise<void> {
    return upgrade.rejoin(this);
  }

  /**
   * `re`: id of the message this answers. `at`: IDs of the members it
   * mentions (the text holds their names as typed). Both are encrypted with
   * the text.
   */
  sendText(text: string, opts: { re?: string; at?: string[]; all?: boolean; th?: string; fwd?: Forwarded } = {}): Promise<void> {
    return compose.sendText(this, text, opts);
  }

  // ---- polls --------------------------------------------------------------------

  /**
   * Start a poll. It travels as a text message that spells it out (what a
   * client from before polls shows), with the poll alongside (shared/poll.ts).
   */
  sendPoll(poll: Poll): Promise<void> {
    return compose.sendPoll(this, poll);
  }

  /** Vote in a poll (choices are option indexes; none takes my vote back). Everyone in the group sees who voted for what. */
  vote(target: string, choice: number[]): Promise<void> {
    return compose.vote(this, target, choice);
  }

  /** Whether I may end this poll: I started it, or I am the owner or an admin. */
  canEndPoll(m: ChatMessage): boolean {
    return compose.canEndPoll(this, m);
  }

  endPoll(target: string): Promise<void> {
    return compose.endPoll(this, target);
  }


  // ---- pins and favourites --------------------------------------------------------

  /** A message of this room as the copy that gets pinned (or kept as a favourite). */
  copyOf(id: string, max = PIN_TEXT_MAX): SavedDraft | undefined {
    return lists.copyOf(this, id, max);
  }

  /**
   * Pin a message of this room for everyone in it, or take the pin down.
   * Any member may. Encrypted like a message: the server cannot tell a pin
   * from anything else, or which message it is about.
   */
  pin(id: string, on = true): Promise<void> {
    return lists.pin(this, id, on);
  }

  /** Put a copy on this room's list, or take it off. (pin() for a message of this room.) */
  keep(item: SavedDraft, on = true): Promise<void> {
    return lists.keep(this, item, on);
  }

  // ---- to-dos ------------------------------------------------------------------

  /** Open tasks first, then finished ones. */
  get taskList(): Task[] {
    return sortTasks(this.tasks.values());
  }

  /**
   * Create a to-do, optionally for a member (`to`) and from a chat message
   * (`src`: its id). Encrypted like any message.
   */
  addTask(text: string, opts: { to?: string; src?: string } = {}): Promise<void> {
    return lists.addTask(this, text, opts);
  }

  /** Tick or untick a to-do, or give it to someone (`to: null` = nobody). */
  setTask(id: string, change: { done?: boolean; to?: string | null }): Promise<void> {
    return lists.setTask(this, id, change);
  }

  /** Remove a to-do (its creator, the owner or an admin). */
  delTask(id: string): Promise<void> {
    return lists.delTask(this, id);
  }


  // ---- webhooks ----------------------------------------------------------------

  /** The group's webhooks (not the deleted ones), oldest first. */
  get hookList(): Hook[] {
    return [...this.hooks.values()].filter((h) => h.gone === undefined).sort((a, b) => a.seq - b.seq);
  }

  /**
   * Owner or admin: add a webhook, so that a program outside the group can
   * send notifications into it (shared/hook.ts). The room gets the hash of
   * its delivery token; members get its name and key inside MLS. Returns the
   * configuration string for the sender: it is not kept anywhere, so this is
   * the only time it can be read. `server`: it is meant for this Veil
   * server's own alerts, which members are told (the server can then read
   * and write this webhook's notifications).
   */
  async addHook(name: string, opts: { server?: boolean } = {}): Promise<string> {
    return lists.addHook(this, name, opts);
  }

  /** Owner or admin: delete a webhook. The room refuses its token from now on; a leaked configuration is replaced by deleting and adding again. */
  async removeHook(id: string): Promise<void> {
    return lists.removeHook(this, id);
  }

  /** @internal The webhooks again (new members and devices cannot read the messages that added them). */
  async resendHooks(): Promise<void> {
    return lists.resendHooks(this);
  }

  // ---- edit, recall, announcement ------------------------------------------------

  /** Whether I may still edit / recall this message (the group's time limit; owner and admins may recall others'). */
  can(action: "edit" | "recall", m: ChatMessage): boolean {
    return compose.can(this, action, m);
  }

  /** Change the text of a message of mine. Encrypted like any message; others see "已编辑". */
  editText(target: string, text: string, at: string[] = []): Promise<void> {
    return compose.editText(this, target, text, at);
  }

  /** Take a message back: every device that has it replaces it with a note. */
  recall(target: string): Promise<void> {
    return compose.recall(this, target);
  }

  /** Owner or admin: post the group's announcement (empty text takes it down). */
  setNotice(text: string): Promise<void> {
    return compose.setNotice(this, text);
  }

  /** Owner only: how long authors may edit or recall their messages (seconds; 0 = no limit). */
  setEditWindow(seconds: number): Promise<void> {
    return this.updateSettings({ edit: cleanEditWindow(seconds) });
  }

  // ---- read receipts ------------------------------------------------------------

  /** @internal */
  readSent = 0;

  /**
   * Tell the group I have read everything up to `upTo` (a log seq). Sent
   * like a chat message: encrypted, without login, no notification. Nothing
   * is sent if this or another device of mine already said so.
   */
  async sendRead(upTo: number): Promise<void> {
    return compose.sendRead(this, upTo);
  }

  /** Current members (other than me and the sender) who have read the message at `seq`. */
  readBy(seq: number, sender: string): string[] {
    return this.members.filter((u) => u !== this.name && u !== sender && (this.reads.get(u) ?? 0) >= seq);
  }

  /**
   * Post an AI answer to the group. The model was called from this browser;
   * the answer is encrypted like any other message.
   */
  sendAiAnswer(text: string, ai: AiMeta): Promise<void> {
    return compose.sendAiAnswer(this, text, ai);
  }

  /**
   * Send an attachment: encrypt it here with a fresh key, upload the
   * ciphertext to the room's file store, then send the key and name to the
   * group in an MLS message. Resolves once the message is on its way.
   */
  async sendFile(data: Uint8Array, name: string, mime = "", voice?: VoiceInfo, fwd?: Forwarded): Promise<FileRef> {
    return compose.sendFile(this, data, name, mime, voice, fwd);
  }

  /** Download an attachment's ciphertext and decrypt it with the key from its message. */
  async fetchFile(file: FileRef): Promise<Uint8Array> {
    return compose.fetchFile(this, file);
  }

  /**
   * React to a message with an emoji, or take the reaction back. Encrypted
   * like any message: the server sees neither the emoji nor which message.
   */
  react(target: string, emoji: string, on = true): Promise<void> {
    return compose.react(this, target, emoji, on);
  }

  /** Tell the room whether this device counts as away (see `away`). */
  setAway(away: boolean) {
    if (this.away === away) return;
    this.away = away;
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ t: "away", away }));
  }

  /** Rename the group. The name is encrypted like any message. */
  rename(name: string): Promise<void> {
    return this.post({ type: "meta", name, ts: Date.now() });
  }

  /**
   * Give the group an avatar (a picture already cropped and shrunk), or with
   * null take it away. Owner and admins. The picture is encrypted here; the
   * group gets its key inside MLS, like the name.
   */
  async setGroupAvatar(picture: Uint8Array | null): Promise<void> {
    if (!this.canManage) throw new Error($t("只有群主和管理员能换群头像"));
    const avatar = picture ? await this.device.uploadAvatar(picture, this.room) : null;
    await this.post({ type: "meta", name: this.groupName, ts: Date.now(), avatar });
    if (!avatar) await this.device.deleteAvatar(this.room).catch((e) => this.log(`[${this.name}] avatar: ${e}`));
  }

  /** A member's avatar as last announced in this group, if they have one. */
  avatarOf(user: string): AvatarRef | undefined {
    return this.profiles.get(user)?.avatar;
  }

  /** @internal Send a request over the socket and wait for its "ok". */
  async op(msg: Record<string, unknown>): Promise<void> {
    return socket.op(this, msg);
  }

  /**
   * Owner only: keep this room's messages on the server for `days` days
   * (null: the server's default). Can only be shorter than the server's.
   */
  setRetention(days: number | null): Promise<void> {
    if (this.role !== "owner") return Promise.reject(new Error($t("只有群主能设置消息保留时间")));
    return this.op({ t: "retention", days });
  }

  /**
   * Add a member by name: all of their devices, each with one of the key
   * packages it published. Returns how many devices were added and how many
   * could not be (no key package waiting; they join when they come online).
   */
  async add(user: string): Promise<{ devices: number; missing: number }> {
    return people.add(this, user);
  }

  /**
   * Owner or admin: add someone, with their consent. People who let anyone
   * add them are added right away; the others get an invitation, and once
   * they accept, an owner or admin who is online adds them (see "accepted").
   */
  async invite(user: string): Promise<{ added: true; devices: number; missing: number } | { added: false; accepted: boolean }> {
    return people.invite(this, user);
  }

  /** Owner or admin: a new invite link (its code and key are only returned here). */
  createLink(days = 7) {
    return admit.createLink(this, days);
  }

  revokeLink(id: string): Promise<void> {
    return admit.revokeLink(this, id);
  }

  /** Owner or admin: let someone in `requests` into the group, or drop the request. */
  answerRequest(user: string, yes: boolean): Promise<void> {
    return admit.answerRequest(this, user, yes);
  }

  /** @internal */
  addingAccepted = new Set<string>();

  // ---- display names ----------------------------------------------------------

  /** What to call a member here: their display name, else their ID. */
  displayName(user: string): string {
    return this.profiles.get(user)?.name || user;
  }

  /**
   * Tell this group my display name (the device's current one), if it has
   * not seen it yet, or with force, again (new members cannot read the
   * earlier announcement). Nothing if I never set one.
   */
  async syncProfile(force = false): Promise<void> {
    return people.syncProfile(this, force);
  }

  // ---- devices -------------------------------------------------------------

  /**
   * Soon, bring the group's devices in line with the directory: add members'
   * new devices, remove revoked ones. Several members may try at once; the
   * room accepts one commit per epoch and the others find nothing left to do.
   */
  scheduleDeviceSync(user?: string) {
    return people.scheduleDeviceSync(this, user);
  }

  /** Add missing devices / remove revoked ones now. */
  syncDevices(): Promise<void> {
    return people.syncDevices(this);
  }

  /** Owner only: allow or forbid @AI in this group. */
  setAiEnabled(on: boolean): Promise<void> {
    return this.updateSettings({ ai: on });
  }

  /** Owner only: set (or with null, remove) the key the whole group uses for @AI. */
  setTeamAi(team: TeamAi | null): Promise<void> {
    return this.updateSettings({ team });
  }

  /**
   * Owner only: send the group's settings (current values, with any changes).
   * Sending them unchanged is how new members learn them.
   */
  updateSettings(change: { ai?: boolean; team?: TeamAi | null; edit?: number }): Promise<void> {
    if (this.role !== "owner") return Promise.reject(new Error($t("只有群主能改这项设置")));
    const team = change.team === undefined ? this.teamAi : change.team && cleanTeamAi(change.team);
    if (change.team && !team) return Promise.reject(new Error($t("共享 Key 的设置不完整")));
    return this.post({ type: "settings", ai: change.ai ?? this.aiEnabled, team, ts: Date.now(), edit: change.edit ?? this.editWindow });
  }

  /** Remove a member: every one of their devices. */
  async remove(user: string) {
    return people.remove(this, user);
  }

  /** Empty commit = rotate our own keys (post-compromise security). */
  async rotate() {
    return this.commit(async () => ({ proposals: [] }));
  }

  /** Owner only: make someone an admin (may add / remove people) or a plain member again. */
  setRole(user: string, role: "admin" | "member"): Promise<void> {
    return this.op({ t: "role", user, role });
  }

  /**
   * @internal Build a commit on the current epoch and get the room to accept
   * it, rebuilding if another commit won the epoch (membership.ts).
   */
  commit(build: (s: ClientState) => Promise<Built | null>, startsGroup = false) {
    return membership.commit(this, build, startsGroup);
  }

  // ---- raw state (tests) -----------------------------------------------------

  exportState(): Uint8Array {
    if (!this.state) throw new Error("no state");
    return encode(clientStateEncoder, this.state);
  }

  importState(bytes: Uint8Array) {
    const s = decode(clientStateDecoder, bytes);
    if (!s) throw new Error("bad state");
    this.state = s;
  }
}




/**
 * Who adds a new device first: its own user's other devices right away, then
 * the owner and admins, then anyone. Whoever is first wins; the rest find
 * nothing to do.
 */
