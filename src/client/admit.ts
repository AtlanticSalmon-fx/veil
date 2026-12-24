// Who may be added to a group without asking, for VeilClient (veil.ts). The
// server says who accepted an invitation or opened an invite link; before an
// owner's or admin's device adds that person, it looks for a reason of its
// own, in what the group's owner and admins told the group inside MLS:
//
//   - someone invited by ID: a record with their ID and identity key;
//   - someone with an invite link: a signature by the key that is in the link
//     (shared/admit.ts), checked with the public half the group was told.
//
// With neither (an invitation or link from before this, an old page, or
// something the server made up), the request is shown to the owner and
// admins, who say yes or ignore it (c.requests).
//
// Someone removed from the group needs a new invitation: a record counts
// only if it was sent in the epoch after the removal or later, so an old one
// that arrives late does not bring them back, and links do not either.
import { type AdmitOp, type LinkProof, ADMIT_SYNC_MAX, checkProof, newLinkKey } from "../shared/admit.js";
import { HttpError } from "./device.js";
import { allowed } from "./roster.js";
import type { VeilClient } from "./veil.js";

/** What this device knows about who may come in. Saved with the room. */
export type Admission = {
  /** Invited by ID: their identity key as the inviter saw it. */
  users: Map<string, string>;
  /** Invite links by id. `gone`: revoked, kept until it would have expired so that an older record does not bring it back. */
  links: Map<string, { pk: string; exp: number; by: string; gone?: true }>;
  /** Removed from the group, and the first epoch without them. */
  out: Map<string, number>;
};
export type SavedAdmission = { users: [string, string][]; links: [string, { pk: string; exp: number; by: string; gone?: true }][]; out: [string, number][] };

/** Someone the server says wants to come in, for whom this device found no reason. `key`: their identity key is not the one that was invited. */
export type JoinRequest = { user: string; by: string; why: "unknown" | "key" };

export const noAdmission = (): Admission => ({ users: new Map(), links: new Map(), out: new Map() });
export const saveAdmission = (a: Admission): SavedAdmission => ({ users: [...a.users], links: [...a.links], out: [...a.out] });
export const loadAdmission = (s: SavedAdmission | undefined): Admission =>
  s ? { users: new Map(s.users), links: new Map(s.links), out: new Map(s.out) } : noAdmission();

/** A record from `sender`, sent in `epoch`. Only the owner's and admins' count. */
export function applyAdmit(c: VeilClient, sender: string, epoch: number, p: AdmitOp) {
  const role = c.roles.get(sender);
  if (role !== "owner" && role !== "admin") {
    c.log(`[${c.name}] ignoring an invitation record from ${sender} (${role ?? "not a member"})`);
    return;
  }
  const a = c.admission;
  const now = Date.now();
  for (const [id, l] of a.links) if (l.exp <= now) a.links.delete(id);
  const letIn = (user: string, ik: string) => {
    if (c.members.includes(user) || epoch < (a.out.get(user) ?? 0)) return;
    a.out.delete(user);
    a.users.set(user, ik);
  };
  const link = (id: string, l: { pk: string; exp: number; by: string }) => {
    // Made by someone who was removed since: they know the link's key.
    if (!a.links.has(id) && l.exp > now && epoch >= (a.out.get(l.by) ?? 0)) a.links.set(id, l);
  };
  if (p.op === "user") letIn(p.user, p.ik);
  else if (p.op === "link") link(p.id, { pk: p.pk, exp: p.exp, by: sender });
  else if (p.op === "unlink") {
    const l = a.links.get(p.id);
    if (l) l.gone = true;
  } else {
    for (const u of p.out) if (!c.members.includes(u) && !a.users.has(u) && !a.out.has(u)) a.out.set(u, epoch);
    for (const u of p.users) letIn(u.user, u.ik);
    for (const { id, ...l } of p.links) link(id, l);
  }
  c.save();
  reconsider(c);
}

/** After a commit: whoever is in needs no record any more; whoever was removed (`out`) needs a new one. */
export function noteAdmission(c: VeilClient, out: string[]) {
  const a = c.admission;
  for (const u of out) {
    a.users.delete(u);
    a.out.set(u, c.epoch);
    for (const l of a.links.values()) if (l.by === u) l.gone = true;
  }
  for (const u of c.members) {
    a.users.delete(u);
    a.out.delete(u);
    c.claims.delete(u);
    c.requests.delete(u);
  }
}

/** The group moved to a new one, whose epochs start over (upgrade.ts). Nothing from the old one can still arrive. */
export function resetEpochs(c: VeilClient) {
  for (const u of c.admission.out.keys()) c.admission.out.set(u, 0);
}

/** The records again, for members and devices that just joined. */
export async function resendAdmission(c: VeilClient): Promise<void> {
  const a = c.admission;
  const now = Date.now();
  const users = [...a.users].slice(-ADMIT_SYNC_MAX).map(([user, ik]) => ({ user, ik }));
  const links = [...a.links].filter(([, l]) => !l.gone && l.exp > now).slice(-ADMIT_SYNC_MAX).map(([id, { pk, exp, by }]) => ({ id, pk, exp, by }));
  const out = [...a.out.keys()].slice(-ADMIT_SYNC_MAX);
  if (users.length || links.length || out.length) await c.post({ type: "admit", ts: now, op: "sync", users, links, out });
}

// ---- inviting ------------------------------------------------------------------------

/** Tell the group that `user` is invited, with the identity key this device knows them by. */
export async function recordInvite(c: VeilClient, user: string): Promise<void> {
  const ik = await c.device.identityOf(user);
  if (ik) await c.post({ type: "admit", ts: Date.now(), op: "user", user, ik });
}

const linksPath = (c: VeilClient) => `/api/rooms/${encodeURIComponent(c.room)}/links`;
async function call<T>(c: VeilClient, method: string, path: string, body?: unknown): Promise<T> {
  const res = await c.device.http(method, path, body);
  const b = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new HttpError(res.status, b.error ?? `HTTP ${res.status}`);
  return b;
}

/** A new invite link. `code` and `key` go into the link and are not kept. */
export async function createLink(c: VeilClient, days: number): Promise<{ id: string; code: string; key: string; expiresAt: number; maxUses: number }> {
  const { key, pk } = await newLinkKey();
  const made = await call<{ id: string; code: string; expiresAt: number; maxUses: number }>(c, "POST", linksPath(c), { days });
  try {
    await c.post({ type: "admit", ts: Date.now(), op: "link", id: made.id, pk, exp: Math.min(made.expiresAt, Date.now() + (days + 1) * 86400_000) });
  } catch (e) {
    // The group never heard of it: take it back.
    call(c, "DELETE", `${linksPath(c)}/${encodeURIComponent(made.id)}`).catch(() => {});
    throw e;
  }
  return { ...made, key };
}

export async function revokeLink(c: VeilClient, id: string): Promise<void> {
  await call(c, "DELETE", `${linksPath(c)}/${encodeURIComponent(id)}`);
  await c.post({ type: "admit", ts: Date.now(), op: "unlink", id });
}

// ---- someone wants to come in --------------------------------------------------------

/** Is there a reason to add `user`? "key": there is, but for another identity key than the one this device knows. */
export async function reasonFor(c: VeilClient, user: string, proof: LinkProof | null): Promise<"yes" | "key" | "unknown"> {
  const a = c.admission;
  if (a.out.has(user)) return "unknown";
  const ik = await c.device.identityOf(user);
  const invited = a.users.get(user);
  if (invited) return invited === ik ? "yes" : "key";
  if (proof) {
    for (const l of a.links.values()) {
      if (l.gone || l.exp <= Date.now() || !(await checkProof(l.pk, user, proof))) continue;
      return proof.ik === ik ? "yes" : "key";
    }
  }
  return "unknown";
}

/**
 * People on the room's member list who have a device but none in the group,
 * and of whom this device does not know that they are still members
 * (roster.ts): they signed out before this was kept, or the server made it
 * up. The list alone is no reason to add them; the person decides.
 */
export function noteStrays(c: VeilClient, user?: string) {
  if (!c.canManage || !c.state || c.removed || c.only) return;
  for (const u of user === undefined ? c.roles.keys() : [user]) {
    if (!c.roles.has(u) || c.members.includes(u) || c.absent.has(u) || c.admission.out.has(u) || c.claims.has(u)) continue;
    c.device
      .devicesOf(u)
      .then((d) => d.active.size && claimed(c, u, "", null))
      .catch((e) => c.log(`[${c.name}] devices of ${u}: ${e}`));
  }
}

/** How long to wait for a record that may still be on its way before asking the person. */
const PATIENCE = 1500;

/**
 * The server says `user` accepted an invitation, or opened a link: add them
 * if there is a reason to and nobody else does first. The one who invited
 * them goes first; other owners and admins wait a little, then check whether
 * it is still needed.
 */
export function claimed(c: VeilClient, user: string, by: string, proof: LinkProof | null) {
  if (!c.canManage || c.members.includes(user) || !allowed(c, user)) return;
  c.claims.set(user, { by, proof });
  consider(c, user, by === c.name ? Math.random() * 300 : 1500 + Math.random() * 2500);
}

function consider(c: VeilClient, user: string, delay: number) {
  if (c.addingAccepted.has(user)) return;
  c.addingAccepted.add(user);
  const still = () => (c.canManage && c.state && !c.removed && !c.members.includes(user) ? c.claims.get(user) : undefined);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  (async () => {
    await wait(delay);
    // Still reading what we missed: the record, or their being added by someone else, may be in it.
    // (If the connection went, they are named again on the next one.)
    if (!c.connected) await c.opening?.catch(() => {});
    if (!c.connected) return;
    for (let patient = true; ; patient = false) {
      const claim = still();
      if (!claim) return;
      const why = await reasonFor(c, user, claim.proof);
      if (why === "yes") {
        c.requests.delete(user);
        await c.add(user);
        return;
      }
      if (!patient || c.requests.has(user)) {
        c.requests.set(user, { user, by: claim.by, why });
        c.onChange?.();
        return;
      }
      await wait(PATIENCE);
    }
  })()
    .catch((e) => c.log(`[${c.name}] adding ${user} after they accepted: ${e}`))
    .finally(() => c.addingAccepted.delete(user));
}

/** The records changed: look again at those who are waiting for the person's answer. */
function reconsider(c: VeilClient) {
  for (const user of c.requests.keys()) consider(c, user, Math.random() * 1000);
}

/** The person looked at a request nobody could vouch for: add them, or drop it. */
export async function answerRequest(c: VeilClient, user: string, yes: boolean): Promise<void> {
  const r = c.requests.get(user);
  if (!r) return;
  if (yes) {
    if (r.why === "key") return;
    await c.add(user);
  } else {
    await call(c, "DELETE", `/api/rooms/${encodeURIComponent(c.room)}/invites/${encodeURIComponent(user)}`);
    // On the member list, so there is no invitation to drop: not asked again until someone invites them.
    if (c.roles.has(user)) {
      c.admission.out.set(user, c.epoch);
      c.save();
    }
  }
  c.requests.delete(user);
  c.claims.delete(user);
  c.onChange?.();
}
