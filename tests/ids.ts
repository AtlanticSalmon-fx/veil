// Random IDs and display names.
//   - registering without a username gives a random, unguessable ID
//   - usernames are still possible, but may not look like a random ID
//   - the recovery key alone finds the account (no ID to remember)
//   - display names go only through MLS: members see them, the server does not
//   - a member who joins later learns everyone's display name
//   - a rename is announced; another device of mine picks up my new name
//   - invite input: an ID or a personal invite link
// Run: npm run dev  (in another shell), then npm run test:ids
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { RANDOM_ID_RE, inviteLink, parseInvite, checkUsername } from "../src/shared/ids.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUN = Date.now().toString(36);
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function waitFor(cond: () => boolean, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

async function person(username = "") {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const api = { baseUrl: BASE, fetch: http.fetch, authenticator: authn };
  const acct = await account.register(api, username);
  return { authn, http, api, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
const deviceFor = (p: Person, http = p.http, store = new MemoryStore()) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: http.fetch, wsHeaders: http.wsHeaders, store });
const notes = (c: VeilClient) => c.messages.filter((m) => m.kind === "system").map((m) => m.text);

async function main() {
  // 1. Pure helpers.
  check(
    "邀请输入：ID、邀请链接、手打时 o/l 写错都能认出来",
    parseInvite("k7xq-m2pd-9fhw-r3tz-c8nb") === "k7xq-m2pd-9fhw-r3tz-c8nb" &&
      parseInvite(" https://veil.example/#u=k7xq-m2pd-9fhw-r3tz-c8nb ") === "k7xq-m2pd-9fhw-r3tz-c8nb" &&
      parseInvite(inviteLink("https://x.example/", "alice_1")) === "alice_1" &&
      parseInvite("K7XQ-M2PD-9FHW-R3TZ-C8NB") === "k7xq-m2pd-9fhw-r3tz-c8nb" &&
      parseInvite("k7xq-m2pd-9fhw-r3tz-c8nl") === "k7xq-m2pd-9fhw-r3tz-c8n1" &&
      parseInvite("not an id!") === null,
  );
  check("自选用户名不能长得像随机 ID", !!checkUsername("abcd-efgh-jkmn-pqrs-tvwx") && checkUsername("alice") === null && !!checkUsername("ab"));
  check("对象自带的属性名不能当用户名", !!checkUsername("constructor") && !!checkUsername("__proto__") && checkUsername("constructive") === null);

  // 2. Register without a username: random ID.
  const a = await person();
  const b = await person();
  const me = await account.me(a.api);
  check("不填用户名注册：服务器给一个随机 ID", RANDOM_ID_RE.test(a.name) && me?.name === a.name && a.name !== b.name, `${a.name} / ${b.name}`);
  const relogin = await account.login({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch, authenticator: a.authn });
  check("随机 ID 账号用 passkey 登录", relogin === a.name, relogin);

  // 3. Username still works; the random shape is refused.
  const named = await person(`ids-${RUN}`);
  const shaped = await person("abcd-efgh-jkmn-pqrs-tvwx").then(() => "ok", (e) => String(e.status));
  check("仍然可以自选用户名；像随机 ID 的用户名被拒（400）", named.name === `ids-${RUN}` && shaped === "400", `自选=${named.name} 冒充格式 → ${shaped}`);

  // 4. Recovery with the 24 words only.
  const http3 = browserLikeFetch(BASE);
  const api3 = { baseUrl: BASE, fetch: http3.fetch, authenticator: new SoftAuthenticator(BASE) };
  const rec = await account.recover(api3, a.phrase);
  const rec2 = await account.me(api3);
  check("只用 24 词找回随机 ID 账号（不用记 ID）", rec.name === a.name && rec2?.name === a.name, rec.name);

  // 5. Display names inside a group.
  const c = await person();
  const [dA, dB, dC] = [deviceFor(a), deviceFor(b), deviceFor(c)];
  for (const d of [dA, dB, dC]) await d.init();
  await dA.setProfile("爱丽丝 Alice");
  await dB.setProfile("鲍勃");
  const ROOM = await dA.createRoom();
  const A = new VeilClient({ device: dA, room: ROOM });
  const B = new VeilClient({ device: dB, room: ROOM });
  const C = new VeilClient({ device: dC, room: ROOM });
  for (const x of [A, B, C]) await x.init();
  await A.connect();
  await A.createGroup("ID 测试群");
  await A.add(b.name);
  await B.connect();
  const ab = await waitFor(() => B.displayName(a.name) === "爱丽丝 Alice" && A.displayName(b.name) === "鲍勃");
  check("显示名在群里互相可见（MLS 加密传递）", ab, `B 看 A=${B.displayName(a.name)}，A 看 B=${A.displayName(b.name)}`);

  // Server never sees them.
  const dump = await fetch(`${BASE}/api/rooms/${ROOM}/debug/dump`).then((r) => (r.ok ? r.text() : ""));
  const leaked = ["爱丽丝", "Alice", "鲍勃"].filter((n) => dump.includes(n) || dump.includes(JSON.stringify(n).slice(1, -1)));
  if (dump) check("服务器存的只有密文，看不到显示名", !leaked.length, leaked.join(","));

  // 6. A later member learns names announced before they joined.
  await A.add(c.name);
  await C.connect();
  const cKnows = await waitFor(() => C.displayName(a.name) === "爱丽丝 Alice" && C.displayName(b.name) === "鲍勃");
  check("后加入的成员也能看到之前设置的显示名（成员会重新加密发送）", cKnows, `C 看 A=${C.displayName(a.name)}，B=${C.displayName(b.name)}`);
  check("没设显示名的成员显示 ID", A.displayName(c.name) === c.name);

  // 7. Rename: announced to the group, and my other device adopts it.
  const httpB2 = browserLikeFetch(BASE);
  await account.login({ baseUrl: BASE, fetch: httpB2.fetch, authenticator: b.authn });
  const dB2 = deviceFor(b, httpB2);
  await dB2.init();
  const B2 = new VeilClient({ device: dB2, room: ROOM });
  await B2.init();
  B2.connect().catch(() => {});
  const b2In = await waitFor(() => !!B2.state && B2.connected && A.deviceCount(b.name) === 2, 20000);
  const b2Knows = await waitFor(() => B2.displayName(a.name) === "爱丽丝 Alice");
  check("自己的新设备进群后也学到别人的显示名", b2In && b2Knows, `B2 看 A=${B2.displayName(a.name)}`);
  await dB.setProfile("Bob 鲍勃");
  await B.syncProfile();
  const renamed = await waitFor(() => A.displayName(b.name) === "Bob 鲍勃" && C.displayName(b.name) === "Bob 鲍勃" && dB2.profile.name === "Bob 鲍勃");
  check("改显示名：成员都看到新名字，我的另一台设备也同步", renamed, `A 看 B=${A.displayName(b.name)}，B2 的名字=${dB2.profile.name}`);
  check("改名时群里有提示（防止悄悄冒充）", notes(A).some((n) => n.includes("「鲍勃」把显示名改成了「Bob 鲍勃」")), notes(A).at(-1));

  // 8. Display names cannot smuggle bidi / control characters.
  await dA.setProfile("evil‮name\u0007");
  check("显示名去掉控制字符和方向覆盖字符", dA.profile.name === "evilname", JSON.stringify(dA.profile.name));

  const errs = [A, B, C, B2].flatMap((x) => x.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));
  for (const x of [A, B, C, B2]) x.disconnect();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
