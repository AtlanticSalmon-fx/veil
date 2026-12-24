// What owners and admins tell the group about who may come in
// (client/admit.ts), as it travels inside MLS messages, and the proof that
// someone holds a group invite link.
//
// A link carries a random key after the "#", next to its code, which the
// server never sees. An Ed25519 key pair is derived from it. The group is
// told the public half; whoever opens the link signs their ID and identity
// key with the private half. A signature and not a shared secret: every
// member reads the record, and none of them can vouch for others with it.
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { fromB64, toB64 } from "./b64.js";
import { verify } from "./identity.js";
import { keyPairFromSeed } from "./recovery.js";
import { asObj } from "./wire.js";

const te = new TextEncoder();
const USER_RE = /^[a-z0-9_-]{1,32}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PK_RE = /^[A-Za-z0-9+/]{43}=$/;
const SIG_RE = /^[A-Za-z0-9+/]{86}==$/;
/** The key in a link: 16 bytes, base64url. */
export const LINK_KEY_RE = /^[A-Za-z0-9_-]{22}$/;
/** At most this many entries of each kind in a list sent again. */
export const ADMIT_SYNC_MAX = 200;

export type AdmitUser = { user: string; ik: string };
export type AdmitLink = { id: string; pk: string; exp: number; by: string };
export type AdmitOp =
  /** `user`, with identity key `ik`, is invited. */
  | { op: "user"; user: string; ik: string }
  /** Whoever proves they hold this link may come in, until `exp`. */
  | { op: "link"; id: string; pk: string; exp: number }
  | { op: "unlink"; id: string }
  /** All of it again, for members and devices that just joined. `out`: people who were removed. */
  | { op: "sync"; users: AdmitUser[]; links: AdmitLink[]; out: string[] };

const list = (x: unknown) => (Array.isArray(x) ? x.slice(0, ADMIT_SYNC_MAX) : []);
const cleanUser = (x: unknown): AdmitUser | null => {
  const v = asObj(x);
  return typeof v?.user === "string" && USER_RE.test(v.user) && typeof v.ik === "string" && PK_RE.test(v.ik) ? { user: v.user, ik: v.ik } : null;
};
const cleanLink = (x: unknown): Omit<AdmitLink, "by"> | null => {
  const v = asObj(x);
  return typeof v?.id === "string" && ID_RE.test(v.id) && typeof v.pk === "string" && PK_RE.test(v.pk) && typeof v.exp === "number" && Number.isFinite(v.exp)
    ? { id: v.id, pk: v.pk, exp: v.exp }
    : null;
};

export function cleanAdmitOp(x: unknown): AdmitOp | undefined {
  const v = asObj(x);
  if (v?.op === "user") {
    const u = cleanUser(v);
    return u ? { op: "user", ...u } : undefined;
  }
  if (v?.op === "link") {
    const l = cleanLink(v);
    return l ? { op: "link", ...l } : undefined;
  }
  if (v?.op === "unlink") return typeof v.id === "string" && ID_RE.test(v.id) ? { op: "unlink", id: v.id } : undefined;
  if (v?.op === "sync") {
    const links = list(v.links).flatMap((x) => {
      const l = cleanLink(x);
      const by = asObj(x)?.by;
      return l && typeof by === "string" && USER_RE.test(by) ? [{ ...l, by }] : [];
    });
    return {
      op: "sync",
      users: list(v.users).map(cleanUser).filter((u): u is AdmitUser => !!u),
      links,
      out: list(v.out).filter((u): u is string => typeof u === "string" && USER_RE.test(u)),
    };
  }
  return undefined;
}

// ---- the proof -------------------------------------------------------------------

/** Sent with a request to join by link: the joiner's identity key, and the link key's signature over it. */
export type LinkProof = { ik: string; sig: string };

export function cleanProof(x: unknown): LinkProof | null {
  const v = asObj(x);
  return typeof v?.ik === "string" && PK_RE.test(v.ik) && typeof v.sig === "string" && SIG_RE.test(v.sig) ? { ik: v.ik, sig: v.sig } : null;
}

const joinMessage = (user: string, ik: string) => te.encode(`veil-link-join-v1\0${user}\0${ik}`);
const linkPair = (key: string) =>
  keyPairFromSeed(hkdf(sha256, fromB64(key.replace(/-/g, "+").replace(/_/g, "/") + "=="), te.encode("veil"), te.encode("veil-group-link-v1"), 32));

/** A new link's key (goes into the link) and its public half (goes to the group). */
export async function newLinkKey(): Promise<{ key: string; pk: string }> {
  const key = toB64(crypto.getRandomValues(new Uint8Array(16))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { key, pk: (await linkPair(key)).publicKey };
}

export async function proveLink(key: string, user: string, ik: string): Promise<LinkProof> {
  const { keyPair } = await linkPair(key);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, joinMessage(user, ik) as BufferSource);
  return { ik, sig: toB64(new Uint8Array(sig)) };
}

export const checkProof = (pk: string, user: string, p: LinkProof): Promise<boolean> => verify(pk, p.sig, joinMessage(user, p.ik));
