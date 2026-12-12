// Blocking, reporting and suspending accounts (src/server/moderation.ts, admin.ts).
//   - a block stops the blocked person opening a one-to-one chat, inviting,
//     or adding the blocker where "anyone may add me" would let them; it
//     does not stop adding someone already in the group (their new devices)
//   - a block reaches the blocker's other devices (sync "blocks")
//   - a report keeps only what the reporter sent; admins list and dismiss them
//   - suspending ends sessions, revokes devices (the group removes them),
//     refuses sign-in and keeps the ID taken; unsuspending lets them sign in
//   - reports are deleted after their time (tidy.ts)
// Run: npm run dev  (in another shell), then npm run test:moderation
import { parseHookConfig, postNote } from "../src/shared/hook.ts";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SyncSocket, type SyncEvent } from "../src/client/sync.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 15000) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

const rand = () => Math.random().toString(36).slice(2, 8);

async function person(username = "", headers: Record<string, string> = {}) {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (url, init) => http.fetch(url, { ...init, headers: { ...((init?.headers as Record<string, string>) ?? {}), ...headers } });
  const api = { baseUrl: BASE, fetch: f, authenticator: authn };
  const acct = await account.register(api, username);
  const device = new VeilDevice({ name: acct.name, baseUrl: BASE, identityKey: acct.keyPair, fetch: f, wsHeaders: http.wsHeaders, store: new MemoryStore() });
  await device.init();
  const call = async (path: string, method = "GET", body?: unknown) => {
    const r = await f(`${BASE}/api${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  return { ...acct, authn, http, api, fetch: f, device, call };
}

async function main() {
  const boss = await person();
  const ADMIN = { "x-veil-admins": boss.name };
  const bossCall = async (path: string, method = "GET", body?: unknown) => {
    const r = await boss.fetch(`${BASE}/api${path}`, { method, headers: { ...ADMIN, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  const a = await person(`mod-a-${rand()}`);
  const b = await person();

  // ---- block ----------------------------------------------------------------------
  // B's second device hears about the block (sync).
  const heard: SyncEvent[] = [];
  let sock: SyncSocket | undefined;
  // (One cookie jar = one session = one device: a second browser needs its own login.)
  {
    const http2 = browserLikeFetch(BASE);
    const api2 = { baseUrl: BASE, fetch: http2.fetch, authenticator: b.authn };
    await account.login(api2);
    const d2 = new VeilDevice({ name: b.name, baseUrl: BASE, identityKey: b.keyPair, fetch: http2.fetch, wsHeaders: http2.wsHeaders, store: new MemoryStore() });
    await d2.init();
    sock = new SyncSocket(d2, { onEvent: (t) => heard.push(t) }, true);
    sock.start();
    await waitFor(() => !!sock?.connected);
  }

  check("屏蔽不存在的账号：404", (await b.call(`/blocks/nobody-${rand()}`, "PUT")).status === 404);
  check("不能屏蔽自己", (await b.call(`/blocks/${b.name}`, "PUT")).status === 400);
  check("屏蔽成功", (await b.call(`/blocks/${a.name}`, "PUT")).status === 200);
  check("屏蔽两次也没问题", (await b.call(`/blocks/${a.name}`, "PUT")).status === 200);
  const list = await b.call("/blocks");
  check("GET /blocks 列出屏蔽的人", JSON.stringify(list.body.blocked) === JSON.stringify([a.name]), JSON.stringify(list.body));
  check("我的另一台设备收到 blocks 事件", await waitFor(() => heard.includes("blocks")));
  check("被屏蔽的人看不到自己的屏蔽名单里有对方（名单只属于自己）", JSON.stringify((await a.call("/blocks")).body.blocked) === "[]");

  // A and B share a group (dev server: anyone may add anyone).
  const room = await a.device.createRoom();
  const A = new VeilClient({ device: a.device, room });
  await A.init();
  await A.connect();
  await A.createGroup("屏蔽测试");
  // B blocked A: A may not add B to a new group via "anyone may add me"...
  const claimNew = await a.call(`/keypackages/${b.name}/claim`, "POST", { room });
  check("被屏蔽的人不能领对方的 KeyPackage 拉进新群，回答和对方很久没上线时一样", claimNew.status === 404 && claimNew.body.consent === undefined && /KeyPackage/.test(claimNew.body.error ?? ""), JSON.stringify(claimNew.body));
  const inv = await a.call(`/rooms/${room}/invite`, "POST", { user: b.name });
  check("被屏蔽的人邀请对方：看起来是等待同意，其实什么都没发生", inv.status === 200 && inv.body.pending === true, JSON.stringify(inv.body));
  const bInv = await b.call("/room-invites");
  check("被屏蔽的一方收不到这个邀请", !bInv.body.invites.some((i: any) => i.room === room), JSON.stringify(bInv.body));
  const dm = await a.call("/dm", "POST", { user: b.name });
  const dmClaim = dm.body.id ? await a.call(`/keypackages/${b.name}/claim`, "POST", { room: dm.body.id }) : { status: 0, body: {} as any };
  check(
    "被屏蔽的人发起私聊：看不出被屏蔽（私聊建了），但拉不进对方，回答和对方很久没上线时一样",
    dm.status === 200 && dm.body.created === true && dmClaim.status === 404 && JSON.stringify(dmClaim.body) === JSON.stringify(claimNew.body),
    JSON.stringify([dm.body, dmClaim.body]),
  );

  // Unblock: all of it works again.
  check("解除屏蔽", (await b.call(`/blocks/${a.name}`, "DELETE")).status === 200);
  check("解除后名单为空", JSON.stringify((await b.call("/blocks")).body.blocked) === "[]");
  await A.add(b.name);
  const B = new VeilClient({ device: b.device, room });
  await B.init();
  await B.connect();
  check("解除屏蔽后可以拉进群", await waitFor(() => !!B.state));
  // Blocked again: someone already in the group can still be handled there (their new devices).
  await b.call(`/blocks/${a.name}`, "PUT");
  const claimIn = await a.call(`/keypackages/${b.name}/claim`, "POST", { room, devices: [] });
  check("已经同在一个群：屏蔽不影响给对方的新设备入群", claimIn.status !== 403, `${claimIn.status} ${JSON.stringify(claimIn.body)}`);
  const dm2 = await a.call("/dm", "POST", { user: b.name });
  const dm2Claim = await a.call(`/keypackages/${b.name}/claim`, "POST", { room: dm2.body.id });
  check("同在一个群，屏蔽后私聊照样拉不进对方", dm2.status === 200 && dm2Claim.status === 404, JSON.stringify([dm2.body, dm2Claim.body]));
  await b.call(`/blocks/${a.name}`, "DELETE");

  // ---- reports ----------------------------------------------------------------------
  check("举报：原因不对 400", (await b.call("/reports", "POST", { user: a.name, reason: "meh" })).status === 400);
  check("举报：不能举报自己", (await b.call("/reports", "POST", { user: b.name, reason: "spam" })).status === 400);
  check("举报：附的消息太多 400", (await b.call("/reports", "POST", { user: a.name, reason: "spam", messages: Array(6).fill({ text: "x", at: 1 }) })).status === 400);
  check("举报：消息太长 400", (await b.call("/reports", "POST", { user: a.name, reason: "spam", messages: [{ text: "x".repeat(2001), at: 1 }] })).status === 400);
  check("举报：没有这个账号 404", (await b.call("/reports", "POST", { user: `nobody-${rand()}`, reason: "spam" })).status === 404);
  const rep = await b.call("/reports", "POST", { user: a.name, reason: "harassment", note: "  一直发骚扰消息 ", messages: [{ text: "你给我等着", at: 1765400000000 }] });
  check("举报成功", rep.status === 200, JSON.stringify(rep.body));
  check("举报（不附消息）成功", (await b.call("/reports", "POST", { user: a.name, reason: "spam" })).status === 200);
  check("普通用户看不到举报", (await b.call("/admin/reports")).status === 403);
  const reps = await bossCall("/admin/reports");
  const mine = reps.body.reports?.filter((r: any) => r.reported === a.name) ?? [];
  const full = mine.find((r: any) => r.reason === "harassment");
  check(
    "管理员看到举报：举报人、原因、说明、附上的消息",
    mine.length === 2 && full?.reporter === b.name && full.note === "一直发骚扰消息" && full.messages?.[0]?.text === "你给我等着" && full.messages[0].at === 1765400000000 && full.suspended === false,
    JSON.stringify(mine),
  );
  check("举报里没有群 ID 之类的额外信息", full && !("room" in full));
  const me = await bossCall("/auth/me");
  check("/me 告诉管理员有几条待处理", me.body.user?.reports >= 2, JSON.stringify(me.body.user));
  check("普通用户的 /me 没有举报数", (await b.call("/auth/me")).body.user?.reports === undefined);
  const spam = mine.find((r: any) => r.reason === "spam");
  check("忽略一条举报", (await bossCall(`/admin/reports/${spam.id}`, "PUT", { outcome: "dismissed" })).status === 200);
  check("同一条不能再处理", (await bossCall(`/admin/reports/${spam.id}`, "PUT", { outcome: "dismissed" })).status === 404);
  const open = await bossCall("/admin/reports");
  check("忽略的不在待处理列表里", !open.body.reports.some((r: any) => r.id === spam.id));
  const all = await bossCall("/admin/reports?handled=1");
  check("显示已处理的：能看到，标着已忽略", all.body.reports.some((r: any) => r.id === spam.id && r.outcome === "dismissed" && r.handledAt));
  const users = await bossCall(`/admin/users?q=${a.name}`);
  check("账号列表显示待处理举报数", users.body.users?.[0]?.reports === 1 && users.body.users[0].suspendedAt === null, JSON.stringify(users.body.users));

  // ---- suspend ----------------------------------------------------------------------
  check("普通用户不能停用别人", (await b.call(`/admin/users/${a.name}`, "PUT", { suspended: true })).status === 403);
  check("管理员不能停用自己", (await bossCall(`/admin/users/${boss.name}`, "PUT", { suspended: true })).status === 409);
  const stillAiOnly = await bossCall(`/admin/users/${a.name}`, "PUT", { ai: true });
  check("只改 AI 权限照旧可以", stillAiOnly.status === 200);
  check("bad request：类型不对", (await bossCall(`/admin/users/${a.name}`, "PUT", { suspended: "yes" })).status === 400);
  const aDevice = a.device.id;
  check("停用前 B 看得到 A 的设备", B.deviceCount(a.name) === 1, String(B.deviceCount(a.name)));
  const hookCfg = parseHookConfig(await A.addHook("A 的通知"));
  await waitFor(() => B.hookList.length === 1);
  check("停用前 A 加的 Webhook 能发通知", (await postNote(hookCfg, { title: "停用前" })).status === 200);
  check("停用", (await bossCall(`/admin/users/${a.name}`, "PUT", { suspended: true })).status === 200);
  check("停用后 A 加的 Webhook 不能再发通知，成员的设备上标成已停用", (await postNote(hookCfg, { title: "停用后" })).status === 403 && (await waitFor(() => B.hookList.length === 0)));
  check("停用后 A 的登录失效", (await a.call("/auth/me")).body.user === null);
  check("停用后 A 的接口都 401", (await a.call("/rooms")).status === 401);
  check("停用后 A 的群连接断开", await waitFor(() => !A.connected, 10000));
  const devs = await b.call(`/users/${a.name}/devices`);
  check("A 的设备都被吊销", devs.status === 200 && devs.body.devices?.length === 0 && devs.body.revoked?.includes(aDevice), JSON.stringify(devs.body));
  check("群里的其他成员把 A 的设备移出加密群", await waitFor(() => B.deviceCount(a.name) === 0, 30000), String(B.deviceCount(a.name)));
  let loginErr = "";
  await account.login({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch, authenticator: a.authn }).catch((e) => (loginErr = String(e?.message ?? e)));
  check("停用的账号不能登录", /停用|suspended/.test(loginErr), loginErr);
  let regErr = "";
  await account.register({ baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch, authenticator: new SoftAuthenticator(BASE) }, a.name).catch((e) => (regErr = String(e?.message ?? e)));
  check("别人不能再用这个 ID 注册", /占用|taken/.test(regErr), regErr);
  const closed = await bossCall("/admin/reports?handled=1");
  check("停用后，关于 A 的待处理举报标成已停用", closed.body.reports.some((r: any) => r.reported === a.name && r.outcome === "suspended" && r.suspended === true), JSON.stringify(closed.body.reports.filter((r: any) => r.reported === a.name)));
  const listed = await bossCall(`/admin/users?q=${a.name}`);
  check("账号列表显示已停用", !!listed.body.users?.[0]?.suspendedAt);
  check("停用的人不能被领 KeyPackage（没有设备了）", (await b.call(`/keypackages/${a.name}/claim`, "POST", { room })).status === 404);

  check("恢复", (await bossCall(`/admin/users/${a.name}`, "PUT", { suspended: false })).status === 200);
  const back = { baseUrl: BASE, fetch: browserLikeFetch(BASE).fetch, authenticator: a.authn };
  const name = await account.login(back).catch((e) => `ERR ${e?.message ?? e}`);
  check("恢复后能重新登录", name === a.name, name);

  // ---- retention ----------------------------------------------------------------------
  // (The tidy below also ends sessions that ran out by then: the open report goes in first.)
  check("再举报一条（留着不处理）", (await b.call("/reports", "POST", { user: boss.name, reason: "other" })).status === 200);
  const later = await fetch(`${BASE}/api/debug/tidy?now=${Date.now() + 31 * 86400_000}`, { method: "POST" }).then((r) => r.json() as Promise<any>);
  check("处理过 30 天的举报被删掉，没处理的还在", later.deleted?.handledReports >= 2 && later.deleted?.openReports === 0, JSON.stringify(later.deleted));
  const muchLater = await fetch(`${BASE}/api/debug/tidy?now=${Date.now() + 91 * 86400_000}`, { method: "POST" }).then((r) => r.json() as Promise<any>);
  check("没人处理的举报 90 天后删掉", muchLater.deleted?.openReports >= 1, JSON.stringify(muchLater.deleted));

  sock?.stop();
  A.disconnect();
  B.disconnect();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
