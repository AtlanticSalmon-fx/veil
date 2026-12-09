// A software passkey (ES256, "none" attestation, user verified) and a
// cookie-jar fetch, so Node tests can go through the real WebAuthn checks.
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import type { Authenticator } from "../src/client/account.ts";

const te = new TextEncoder();
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource));
const cat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of p) (out.set(x, o), (o += x.length));
  return out;
};
const u32 = (n: number) => new Uint8Array([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);

// WebCrypto gives raw r||s; WebAuthn wants an ASN.1 DER ECDSA signature.
function derSig(raw: Uint8Array) {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    b = b.subarray(i);
    if (b[0] & 0x80) b = cat(new Uint8Array([0]), b);
    return cat(new Uint8Array([0x02, b.length]), b);
  };
  const body = cat(int(raw.subarray(0, 32)), int(raw.subarray(32)));
  return cat(new Uint8Array([0x30, body.length]), body);
}

interface Cred {
  id: Uint8Array;
  rpId: string;
  userHandle: string;
  key: CryptoKeyPair;
  counter: number;
}

/** One authenticator holding any number of passkeys (like a phone). */
export class SoftAuthenticator implements Authenticator {
  creds: Cred[] = [];
  constructor(private origin: string, public userVerified = true) {}

  private clientData(type: string, challenge: string) {
    return te.encode(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }
  private flags(at: boolean) {
    return (at ? 0x40 : 0) | (this.userVerified ? 0x04 : 0) | 0x01;
  }

  async create(o: Parameters<Authenticator["create"]>[0]) {
    const key = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey("jwk", key.publicKey);
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2], [3, -7], [-1, 1],
        [-2, isoBase64URL.toBuffer(jwk.x!)],
        [-3, isoBase64URL.toBuffer(jwk.y!)],
      ]),
    );
    const id = crypto.getRandomValues(new Uint8Array(16));
    const rpId = o.rp.id!;
    // Like a real authenticator: a new passkey for the same account replaces the old one.
    this.creds = this.creds.filter((c) => !(c.rpId === rpId && c.userHandle === o.user.id));
    this.creds.push({ id, rpId, userHandle: o.user.id, key, counter: 0 });
    const authData = cat(
      await sha256(te.encode(rpId)),
      new Uint8Array([this.flags(true)]),
      u32(0),
      new Uint8Array(16), // aaguid
      new Uint8Array([0, id.length]),
      id,
      cose,
    );
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]) as never,
    );
    const b64 = isoBase64URL.fromBuffer;
    return {
      id: b64(id),
      rawId: b64(id),
      type: "public-key" as const,
      response: {
        clientDataJSON: b64(this.clientData("webauthn.create", o.challenge)),
        attestationObject: b64(attestationObject),
        transports: ["internal" as const],
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform" as const,
    };
  }

  async get(o: Parameters<Authenticator["get"]>[0]) {
    const cred = this.creds.find((c) => c.rpId === o.rpId);
    if (!cred) throw new Error("no passkey for this site");
    cred.counter++;
    const authData = cat(await sha256(te.encode(cred.rpId)), new Uint8Array([this.flags(false)]), u32(cred.counter));
    const cd = this.clientData("webauthn.get", o.challenge);
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, cred.key.privateKey, cat(authData, await sha256(cd)) as BufferSource),
    );
    const b64 = isoBase64URL.fromBuffer;
    return {
      id: b64(cred.id),
      rawId: b64(cred.id),
      type: "public-key" as const,
      response: {
        clientDataJSON: b64(cd),
        authenticatorData: b64(authData),
        signature: b64(derSig(sig)),
        userHandle: cred.userHandle,
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform" as const,
    };
  }
}

/** fetch with a cookie jar and the Origin header a browser would send. */
export function browserLikeFetch(origin: string) {
  const jar = new Map<string, string>();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const f: typeof fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (jar.size) headers.set("cookie", cookie());
    headers.set("origin", origin);
    const res = await fetch(input, { ...init, headers });
    for (const sc of res.headers.getSetCookie()) {
      const [kv, ...attrs] = sc.split(/;\s*/);
      const i = kv.indexOf("=");
      const [k, v] = [kv.slice(0, i), kv.slice(i + 1)];
      if (!v || attrs.some((a) => /^max-age=0$/i.test(a))) jar.delete(k);
      else jar.set(k, v);
    }
    return res;
  };
  return { fetch: f, jar, wsHeaders: () => ({ cookie: cookie(), origin }) };
}
