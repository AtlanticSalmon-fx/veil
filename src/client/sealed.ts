// Sending a chat payload, for VeilClient (veil.ts): encrypt it with MLS, pad
// it, and post it without the login cookie (sealed sender), authorised by a
// token only members can derive. Retries, re-encrypting after the epoch
// moved, and the outbox kept across reloads are handled here.
import { createApplicationMessage, encode, mlsExporter, mlsMessageEncoder } from "ts-mls";
import { sha256 } from "@noble/hashes/sha2.js";
import { pad } from "../shared/pad.js";
import { toB64 } from "../shared/b64.js";
import { $t } from "../shared/i18n/index.js";
import type { VeilClient } from "./veil.js";
import { type Payload, notifies } from "./messages.js";
import { suspended } from "./upgrade.js";

const te = new TextEncoder();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function sendAppNow(c: VeilClient, payload: Payload, tries = 0) {
  if (!c.state || c.removed) throw new Error("not in a group");
  if (!c.ws || c.ws.readyState !== 1) throw new Error($t("没有连上服务器"));
  // Chat messages carry the timer they were sent under (receivers also
  // apply the group's, whichever is shorter).
  if ((payload.type === "text" || payload.type === "file" || payload.type === "ai") && payload.exp === undefined && c.timer) {
    payload = { ...payload, exp: c.timer };
  }
  if (payload.type === "task" && payload.op === "add" && payload.exp === undefined && c.timer) payload = { ...payload, exp: c.timer };
  if (suspended(c)) {
    // The group is being upgraded (upgrade.ts): this goes out from the new one.
    const id = crypto.randomUUID();
    c.pendingApp.set(id, { payload, tries });
    c.parked.push(id);
    c.save();
    c.onChange?.();
    return;
  }
  const res = await createApplicationMessage({
    context: c.ctx,
    state: c.state,
    // Padded to a size bucket, so the ciphertext does not give away the length.
    message: pad(te.encode(JSON.stringify(payload))),
  });
  c.state = res.newState;
  c.wipe(res.consumed);
  const id = crypto.randomUUID();
  c.pendingApp.set(id, { payload, tries });
  const { token } = await sendToken(c);
  postSealed(c, id, c.epoch, toB64(encode(mlsMessageEncoder, res.message)), token);
  c.save();
  c.onChange?.();
}

/**
 * This epoch's send token: any member can derive it from MLS, the server
 * only knows its hash. Posting with it proves membership without saying
 * who is posting.
 */
export async function sendToken(c: VeilClient, state = c.state!): Promise<{ token: string; hash: string }> {
  const epoch = Number(state.groupContext.epoch);
  if (state === c.state && c.tokenCache?.epoch === epoch) return c.tokenCache;
  const raw = await mlsExporter(state.keySchedule.exporterSecret, "veil send token", new Uint8Array(), 32, c.device.ctxFor(state.groupContext.cipherSuite).cipherSuite);
  const t = { epoch, token: toB64(raw), hash: hex(sha256(raw)) };
  if (state === c.state) c.tokenCache = t;
  return t;
}

/**
 * Sealed sender: post the ciphertext without our login cookie. Our echo
 * comes back over the socket like everyone's; failures are handled here.
 */
export function postSealed(c: VeilClient, id: string, epoch: number, data: string, token: string, attempt = 0) {
  c.postChain = c.postChain.then(async () => {
    let status = 0;
    let body: { ok?: boolean; reason?: string; epoch?: number; error?: string } = {};
    try {
      const r = await fetch(c.api("/send"), {
        method: "POST",
        credentials: "omit",
        headers: { "content-type": "application/json" },
        // quiet: not a chat message (names, settings, timers), so nobody needs a notification.
        body: JSON.stringify({ id, epoch, data, token, quiet: !notifies(c.pendingApp.get(id)?.payload) }),
      });
      status = r.status;
      body = (await r.json().catch(() => ({}))) as typeof body;
      if (r.ok && body.ok) return;
    } catch (e) {
      // Network trouble: try the same ciphertext again a few times.
      if (attempt < 4 && c.pendingApp.has(id)) {
        setTimeout(() => postSealed(c, id, epoch, data, token, attempt + 1), 500 * 2 ** attempt);
        return;
      }
      c.log(`[${c.name}/${c.room}] sealed send failed: ${e}`);
    }
    await c.enqueue(() => sealedFailed(c, id, epoch, data, status, body));
  });
}

export async function sealedFailed(c: VeilClient, id: string, epoch: number, data: string, status: number, body: { reason?: string; epoch?: number; error?: string }) {
  const p = c.pendingApp.get(id);
  if (!p) return;
  const tries = (p.tries ?? 0) + 1;
  if (body.reason === "no-token" && body.epoch === epoch && epoch === c.epoch && tries < 5) {
    // Nobody registered this epoch's token yet (a new room, or one from
    // before sealed sender). Register it over our socket, then post again.
    p.tries = tries;
    const t = await sendToken(c);
    // Not awaited here: the "ok" comes through this same queue.
    c.op({ t: "token", epoch, hash: t.hash }).then(
      () => postSealed(c, id, epoch, data, t.token),
      () => c.enqueue(() => sealedFailed(c, id, epoch, data, 0, {})),
    );
    return;
  }
  c.pendingApp.delete(id);
  if (body.reason === "stale-epoch" || body.reason === "no-token") {
    // The epoch moved on: re-encrypt once we have caught up.
    c.stats.appRejects++;
    if (tries < 10) c.enqueue(() => c.sendAppNow(p.payload, tries)).catch((e) => c.fail(e));
    return;
  }
  if (body.reason === "bad-token" && tries < 3) {
    // Someone registered a wrong token for this epoch. Start a new epoch
    // (our commit carries the right token) and send again after it.
    c.rotate()
      .catch((e) => c.fail(e))
      .finally(() => c.enqueue(() => c.sendAppNow(p.payload, tries)).catch((e) => c.fail(e)));
    return;
  }
  // Could not reach the server: keep it in the outbox, resent on the next connect.
  if (status === 0) {
    c.pendingApp.set(id, p);
    c.restoredOutbox.add(id);
    return;
  }
  c.save();
  c.onChange?.();
  c.fail(new Error(body.error ?? $t("发送失败（HTTP {status}）", { status })));
}
