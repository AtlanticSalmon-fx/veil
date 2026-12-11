// Passkeys inside the Android app go through Android's Credential Manager
// (app/android VeilPasskey.java) instead of the WebView's own WebAuthn, which
// failed for "a passkey on another device" (QR code) on a real phone. Same
// options and responses as in the browser; the server checks them the same way.
// An older app without this answers "unknown op": then the WebView's WebAuthn.
import { browserAuthenticator, type Authenticator } from "../src/client/account.js";
import { appPasskey, appPushPresent } from "./appPush.js";
import { $t } from "./i18n/index.js";

let native = appPushPresent;

async function viaApp<T>(kind: "create" | "get", options: unknown, fallback: () => Promise<T>): Promise<T> {
  if (!native) return fallback();
  try {
    return (await appPasskey(kind, options)) as T;
  } catch (e) {
    const m = (e as Error)?.message;
    if (m === "unknown op" || m === "unavailable") {
      native = false;
      return fallback();
    }
    if (m === "cancelled") throw new Error($t("已取消"));
    if (m === "none") throw new Error($t("这台手机上没有这个网站的 passkey，可以选「其他设备上的通行密钥」扫码，或用恢复密钥"));
    // Anything else is Credential Manager refusing the request itself (on a real phone:
    // "The incoming request cannot be validated"). The WebView's own WebAuthn worked
    // there for passkeys on this phone, so use that from now on in this page.
    console.warn("app passkey", m);
    native = false;
    return fallback();
  }
}

export const appAuthenticator: Authenticator | undefined = appPushPresent
  ? {
      create: (o) => viaApp("create", o, () => browserAuthenticator.create(o)),
      get: (o) => viaApp("get", o, () => browserAuthenticator.get(o)),
    }
  : undefined;
