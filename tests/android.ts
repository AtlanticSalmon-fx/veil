// Passkeys inside the Android app (src/server/android.ts):
//   - /.well-known/assetlinks.json names the official app (package + signing certificate)
//   - a passkey whose clientDataJSON says android:apk-key-hash:<official app> registers and signs in,
//     while the page's own requests still carry the site's Origin header (that is how the app's WebView behaves)
//   - a passkey from any other app is refused
//   - ANDROID_APPS parsing: extra apps, "none", malformed entries
// Run: npm run dev  (in another shell), then npm run test:android
import * as account from "../src/client/account.ts";
import { OFFICIAL_APP, androidApps, apkKeyHashOrigin } from "../src/server/android.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

// ---- the file Android reads ----
const r = await fetch(`${BASE}/.well-known/assetlinks.json`);
const links = (await r.json().catch(() => null)) as any;
check("assetlinks.json is served as JSON", r.ok && /application\/json/.test(r.headers.get("content-type") ?? ""), `${r.status} ${r.headers.get("content-type")}`);
check(
  "it lets the official app use this site's passkeys",
  Array.isArray(links) &&
    links.some(
      (l: any) =>
        l.relation?.includes("delegate_permission/common.get_login_creds") &&
        l.relation?.includes("delegate_permission/common.handle_all_urls") &&
        l.target?.namespace === "android_app" &&
        l.target?.package_name === OFFICIAL_APP.package &&
        l.target?.sha256_cert_fingerprints?.includes(OFFICIAL_APP.sha256),
    ),
  JSON.stringify(links),
);

// ---- passkeys made inside the app ----
const APP_ORIGIN = apkKeyHashOrigin(OFFICIAL_APP.sha256);
check("app origin looks like Android's", /^android:apk-key-hash:[\w-]{43}$/.test(APP_ORIGIN), APP_ORIGIN);

function inApp(origin: string) {
  const http = browserLikeFetch(BASE); // the WebView's requests come from the server's own page
  return { baseUrl: BASE, fetch: http.fetch, authenticator: new SoftAuthenticator(origin) };
}
const err = (p: Promise<unknown>) => p.then(() => "ok", (e) => `${e.status ?? ""} ${e.message}`);

const app = inApp(APP_ORIGIN);
const reg = await err(account.register(app));
check("register with a passkey from the official app", reg === "ok", reg);
const fresh = { ...inApp(APP_ORIGIN), authenticator: app.authenticator };
const login = await err(account.login(fresh));
check("sign in with it again", login === "ok", login);

const other = apkKeyHashOrigin("00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF");
const bad = await err(account.register(inApp(other)));
check("a passkey from another app is refused", bad !== "ok", bad);
const evil = await err(account.register(inApp("https://evil.example")));
check("a passkey from another website is still refused", evil !== "ok", evil);

// ---- ANDROID_APPS ----
const FP = "ab:cd:" + "01:".repeat(29) + "ef";
const FPU = FP.toUpperCase();
const pkgs = (s?: string) => androidApps(s).map((a) => `${a.package}=${a.sha256}`);
check("default: only the official app", JSON.stringify(pkgs(undefined)) === JSON.stringify([`${OFFICIAL_APP.package}=${OFFICIAL_APP.sha256}`]));
check("a team's own app is added next to it", JSON.stringify(pkgs(`chat.team.app=${FP}`)) === JSON.stringify([`${OFFICIAL_APP.package}=${OFFICIAL_APP.sha256}`, `chat.team.app=${FPU}`]));
check('"none" drops the official app', pkgs("none").length === 0 && JSON.stringify(pkgs(`none, chat.team.app=${FP}`)) === JSON.stringify([`chat.team.app=${FPU}`]));
check("malformed entries are skipped", pkgs("none,chat.team.app=12:34,notapackage=" + FP + ",chat.x.app").length === 0);
check("fingerprint without colons works", pkgs(`none,chat.team.app=${FP.replace(/:/g, "")}`)[0] === `chat.team.app=${FPU}`);

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
