// The Android app (app/, docs/app.md) and passkeys.
//
// Inside the app, passkeys go through Android's Credential Manager on the app's
// behalf. Android only allows that when this site names the app in
// /.well-known/assetlinks.json, and the passkey's clientDataJSON then carries
// the app's origin, "android:apk-key-hash:<SHA-256 of its signing certificate>",
// instead of https://<this site>. So this site serves that file and accepts
// those origins next to its own.
//
// By default that is the official app (GitHub Releases of AtlanticSalmon-fx/veil).
// ANDROID_APPS (repository variable VEIL_ANDROID_APPS) changes the list:
//   "chat.example.app=AB:CD:…"  also trust an app a team built and signed itself
//                               (comma separated; fingerprint from `keytool -list -v`)
//   "none"                      trust no app, not even the official one
//   "none,chat.example.app=…"   only the team's own app
// Trusting an app means trusting whoever holds its signing key with passkey
// sign-in to this site (docs/threat-model.md).
import { Hono } from "hono";

export interface AndroidEnv {
  ANDROID_APPS?: string;
}

export interface AndroidApp {
  package: string;
  /** SHA-256 of the signing certificate, upper-case hex with colons (as keytool prints it). */
  sha256: string;
}

export const OFFICIAL_APP: AndroidApp = {
  package: "chat.veil.app",
  sha256: "63:E2:0E:03:51:68:58:C2:FF:7C:55:BA:AC:17:8E:96:9E:4B:64:EB:7C:F1:1A:3C:A1:0D:DD:F9:32:E0:28:57",
};

const PACKAGE = /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/;

/** The apps this site trusts, from ANDROID_APPS. Malformed entries are skipped. */
export function androidApps(setting: string | undefined): AndroidApp[] {
  const parts = (setting ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const apps = parts.some((p) => p.toLowerCase() === "none") ? [] : [OFFICIAL_APP];
  for (const p of parts) {
    const m = /^([^=\s]+)\s*=\s*([0-9A-Fa-f:]+)$/.exec(p);
    if (!m || !PACKAGE.test(m[1])) continue;
    const hex = m[2].replace(/:/g, "").toUpperCase();
    if (!/^[0-9A-F]{64}$/.test(hex)) continue;
    const sha256 = hex.match(/../g)!.join(":");
    if (!apps.some((a) => a.package === m[1] && a.sha256 === sha256)) apps.push({ package: m[1], sha256 });
  }
  return apps;
}

/** clientDataJSON origin of a passkey made inside an app: android:apk-key-hash:<base64url, no padding>. */
export function apkKeyHashOrigin(sha256: string): string {
  const bytes = Uint8Array.from(sha256.split(":"), (h) => parseInt(h, 16));
  const b64 = btoa(String.fromCharCode(...bytes));
  return "android:apk-key-hash:" + b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const androidOrigins = (env: AndroidEnv) => androidApps(env.ANDROID_APPS).map((a) => apkKeyHashOrigin(a.sha256));

export const android = new Hono<{ Bindings: AndroidEnv }>();

// Digital Asset Links: "these apps may use this site's passkeys".
// Both relations, as in Google's Credential Manager examples: with get_login_creds alone the
// WebView's WebAuthn works, but Credential Manager can refuse the request ("The incoming
// request cannot be validated" / "RP ID cannot be validated"). The app has no https links,
// so handle_all_urls opens nothing in it.
android.get("/.well-known/assetlinks.json", (c) =>
  c.json(
    androidApps(c.env.ANDROID_APPS).map((a) => ({
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name: a.package, sha256_cert_fingerprints: [a.sha256] },
    })),
    200,
    { "cache-control": "public, max-age=3600" },
  ),
);
