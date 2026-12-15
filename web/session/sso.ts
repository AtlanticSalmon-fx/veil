// Going to the identity provider and, inside the phone app, coming back.
//
// In a browser the page itself goes to the provider and returns to /#sso
// (takeSsoFromHash, below). Inside the phone app (app/) the page
// lives in a web view: many providers refuse to show their sign-in page
// there, and none of the phone's saved sign-ins exist in it. So the provider's
// page opens in the phone's browser instead (the shell hands every other
// site to it), and this page stays where it is. When the sign-in is done the
// browser shows "back to the app", a link that opens the app at
// /#ssoapp=<one-time code>. The code is only good together with a secret
// that never left this page (src/server/sso.ts, /claim).
import * as account from "../../src/client/account.js";
import { inApp } from "../app.js";
import { $t } from "../i18n/index.js";
import { markBackedUp } from "../onboarding.js";
import { api, showError, ssoName, toast, ui } from "./core.js";

/** The secret of the sign-in this app started (kept across the app being closed while the browser is in front). */
const APP_VERIFIER = "veil:ssoApp";

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * Send the person to the identity provider. Resolves to false inside the
 * phone app, where this page stays (the provider opened in the phone's
 * browser); in a browser it never resolves, the page is on its way out.
 */
export async function goToProvider(purpose: "login" | "link" | "stepup"): Promise<false> {
  if (!inApp) {
    location.href = await account.ssoStart(api, purpose);
    return new Promise<false>(() => {});
  }
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const url = await account.ssoStart(api, purpose, challenge);
  localStorage.setItem(APP_VERIFIER, verifier);
  location.href = url;
  ui.ssoWaiting = true; // the sign-in and link pages say so for as long as it takes
  toast(ssoWaitingText());
  return false;
}

/** What the page says while the person is in the phone's browser. */
export const ssoWaitingText = () => $t("已在浏览器里打开{name}的登录页，完成后回到 Veil", { name: ssoName() });

const codeInHash = () => new URLSearchParams(location.hash.slice(1)).get("ssoapp");

/**
 * Back in the phone app with the browser's one-time code (/#ssoapp=<code>):
 * take the sign-in over, and leave the address as a browser's would be
 * (/#sso), so the rest is the same. A code this page did not ask for is dropped.
 */
export async function claimSsoApp(): Promise<void> {
  const code = codeInHash();
  if (code === null) return;
  const verifier = localStorage.getItem(APP_VERIFIER);
  localStorage.removeItem(APP_VERIFIER);
  let hash = "";
  if (verifier && /^[A-Za-z0-9_-]{1,100}$/.test(code)) {
    await account.ssoClaim(api, code, verifier).then(
      () => (hash = "#sso"),
      () => {},
    );
  }
  history.replaceState(history.state, "", location.pathname + location.search + hash);
  if (!hash) toast($t("这个登录已经用过或者过期了，请重新登录"));
}

// The app usually still has this page open when the link arrives: only the
// part after # changes. Start over, as a browser coming back from the provider does.
if (inApp) window.addEventListener("hashchange", () => codeInHash() !== null && location.reload());

// ---- signing in and linking (src/server/sso.ts) ---------------------------------
// Signing in at the identity provider takes the page away and brings it back
// to /#sso. start() then asks the server what came of it. (Inside the phone
// app the provider opens in the phone's browser instead: session/sso.ts.)

/** Go to the identity provider to sign in. */
export async function ssoLogin() {
  await goToProvider("login");
}

/**
 * Link the signed-in account to an account at the identity provider. The
 * link is signed by the account's identity key: `phrase` is needed where
 * this browser does not have it yet.
 */
export async function ssoLinkAccount(phrase = "") {
  const me = ui.me!;
  if (!(await account.loadIdentity(me.name))) {
    if (!phrase.trim()) throw new Error($t("关联需要这个账号的恢复密钥：请输入 24 个词"));
    await account.saveIdentity(me.name, await account.unlockWithPhrase(phrase, me.identityKey));
    markBackedUp(me.name);
  }
  await goToProvider("link");
}

/** Whether this browser holds the signed-in account's identity key (linking needs it). */
export const hasIdentityHere = async () => !!ui.me && !!(await account.loadIdentity(ui.me.name));

/** Back from the provider (/#sso): finish what was started there. Returns what start() still has to do. */
export async function takeSsoFromHash(): Promise<"" | "register" | "stepUp"> {
  if (!new URLSearchParams(location.hash.slice(1)).has("sso")) return "";
  history.replaceState(history.state, "", location.pathname + location.search);
  try {
    const o = await account.ssoFinish(api);
    if ("register" in o) return "register";
    if ("stepUp" in o) return "stepUp";
    if ("link" in o) {
      const me = await account.me(api);
      const kp = me && (await account.loadIdentity(me.name));
      if (!me || !kp) throw new Error($t("关联需要这个账号的恢复密钥：请输入 24 个词"));
      await account.ssoLink(api, me.name, kp, o.link);
      toast($t("已关联{name}：以后用它登录", { name: ssoName() }));
    }
  } catch (e) {
    // A reload of /#sso after it was used: nothing to say.
    if (!(e instanceof account.ApiError && e.status === 400)) showError(e);
    sessionStorage.removeItem("veil:ssoRevoke");
  }
  return "";
}
