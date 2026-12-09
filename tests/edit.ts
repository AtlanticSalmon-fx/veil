// Edit, recall, @everyone and the group announcement (VeilClient).
//   - an edit / recall is an encrypted instruction naming a message; members
//     apply it only from the message's author, within the group's time limit
//     (the owner and admins may recall anyone's)
//   - "@所有人" counts only from the owner and admins
//   - the announcement is group state set by the owner or an admin, repeated
//     for members who join later
// Run: npm run dev  (in another shell), then npm run test:edit
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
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

async function person() {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const api = { baseUrl: BASE, fetch: http.fetch, authenticator: authn };
  const acct = await account.register(api, "");
  return { authn, http, api, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
const deviceFor = (p: Person, store = new MemoryStore()) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store });
const find = (c: VeilClient, text: string) => c.messages.find((m) => m.kind === "text" && m.text === text);
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);


/** Send a payload as-is, the way a modified client could. */
const forge = (c: VeilClient, payload: unknown) => (c as any).enqueue(() => (c as any).sendAppNow(payload)) as Promise<void>;
const settle = () => new Promise((r) => setTimeout(r, 400));

async function main() {
  const [a, b, c, d] = [await person(), await person(), await person(), await person()];
  const storeA = new MemoryStore();
  const [dA, dB, dC, dD] = [deviceFor(a, storeA), deviceFor(b), deviceFor(c), deviceFor(d)];
  for (const x of [dA, dB, dC, dD]) await x.init();
  const ROOM = await dA.createRoom();
  const [A, B, C, D] = [dA, dB, dC, dD].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C, D]) await x.init();
  await A.connect();
  await A.createGroup("撤回和公告测试");
  await A.add(b.name);
  await A.add(c.name);
  await B.connect();
  await C.connect();
  await waitFor(() => !!B.state && !!C.state && B.epoch === A.epoch && C.epoch === A.epoch);
  await A.setRole(b.name, "admin");
  await waitFor(() => C.roles.get(b.name) === "admin" && B.role === "admin");
  const all = [A, B, C];

  // 1. Edit.
  await C.sendText("周五发版", { at: [b.name] });
  await waitFor(() => all.every((x) => !!find(x, "周五发版")));
  const id = find(C, "周五发版")!.id;
  await C.editText(id, "周六发版");
  await waitFor(() => all.every((x) => x.messages.find((m) => m.id === id)?.text === "周六发版"));
  const eA = A.messages.find((m) => m.id === id)!;
  check("编辑：所有人看到新内容并标记已编辑", all.every((x) => x.messages.find((m) => m.id === id)?.text === "周六发版") && !!eA.edited && eA.kind === "text");
  check("编辑后没再提到的人不再算提到", eA.at === undefined);
  await forge(B, { type: "edit", target: id, text: "被别人改了", ts: Date.now() });
  await settle();
  check("别人（包括管理员）发的编辑指令被忽略", all.every((x) => x.messages.find((m) => m.id === id)?.text === "周六发版"));
  check("不能编辑别人的消息", await B.editText(id, "x").then(() => false, () => true));

  // 2. Recall.
  await B.sendText("回复一下", { re: id });
  await waitFor(() => all.every((x) => !!find(x, "回复一下")));
  await C.react(id, "👍");
  await C.recall(id);
  await waitFor(() => all.every((x) => x.messages.find((m) => m.id === id)?.recalled === true));
  const rA = A.messages.find((m) => m.id === id)!;
  const rC = C.messages.find((m) => m.id === id)!;
  check("撤回：原文、回应都没了，只留一行说明", rA.kind === "system" && rA.text === `{@${c.name}}撤回了一条消息` && !rA.reactions && rC.text === "你撤回了一条消息", rA.text);
  await forge(C, { type: "edit", target: id, text: "撤回后再改", ts: Date.now() });
  await settle();
  check("撤回后的消息不能再编辑", A.messages.find((m) => m.id === id)!.text === rA.text);

  // 3. Owner / admin recall someone else's; a plain member cannot.
  await C.sendText("不合适的话");
  await A.sendText("群主的话");
  await waitFor(() => all.every((x) => !!find(x, "不合适的话") && !!find(x, "群主的话")));
  const bad = find(B, "不合适的话")!.id;
  const own = find(B, "群主的话")!.id;
  check("普通成员不能撤回别人的消息", !C.can("recall", find(C, "群主的话")!) && (await C.recall(own).then(() => false, () => true)));
  await forge(C, { type: "recall", target: own, ts: Date.now() });
  await forge(B, { type: "recall", target: own, ts: Date.now() });
  await settle();
  check("成员伪造的撤回指令被忽略；管理员也撤不了群主的", all.every((x) => !!find(x, "群主的话")));
  await B.recall(bad);
  await waitFor(() => all.every((x) => x.messages.find((m) => m.id === bad)?.recalled === true));
  check("管理员可以撤回成员的消息，并写明是谁撤的", A.messages.find((m) => m.id === bad)!.text === `{@${b.name}}撤回了{@${c.name}}的一条消息`, A.messages.find((m) => m.id === bad)!.text);

  // 4. Time limit (owner's setting).
  check("默认时限 24 小时", A.editWindow === 86400 && C.editWindow === 86400);
  check("只有群主能改时限", await B.setEditWindow(120).then(() => false, () => true));
  await A.setEditWindow(120);
  await waitFor(() => all.every((x) => x.editWindow === 120));
  check("改时限会在群里留一行说明", C.messages.some((m) => m.kind === "system" && m.text.includes("撤回和编辑时限设为 2 分钟")));
  await C.sendText("过期的话");
  await waitFor(() => all.every((x) => !!find(x, "过期的话")));
  const old = find(C, "过期的话")!.id;
  check("消息记下了服务器收到的时间", all.every((x) => (find(x, "过期的话")!.recv ?? 0) > Date.now() - 60_000));
  for (const x of all) find(x, "过期的话")!.recv! -= 200_000; // as if sent over 3 minutes ago
  check("过了时限：自己不能再编辑和撤回", !C.can("edit", find(C, "过期的话")!) && (await C.recall(old).then(() => false, () => true)));
  await forge(C, { type: "edit", target: old, text: "超时还改", ts: Date.now() });
  await forge(C, { type: "recall", target: old, ts: Date.now() });
  await settle();
  check("过了时限发来的编辑和撤回指令被忽略", all.every((x) => !!find(x, "过期的话")));
  check("群主和管理员撤回别人的消息不受时限限制", A.can("recall", find(A, "过期的话")!));

  // 5. @everyone.
  await B.sendText("@所有人 明天十点开会", { all: true });
  await waitFor(() => all.every((x) => !!find(x, "@所有人 明天十点开会")));
  check("管理员 @所有人：每个人都收到标记", all.every((x) => find(x, "@所有人 明天十点开会")!.all === true));
  check("普通成员不能 @所有人", await C.sendText("@所有人 我也来", { all: true }).then(() => false, () => true));
  await forge(C, { type: "text", text: "@所有人 伪造的", all: true, ts: Date.now() });
  await waitFor(() => all.every((x) => !!find(x, "@所有人 伪造的")));
  check("成员伪造的 @所有人 只是普通文字", all.every((x) => find(x, "@所有人 伪造的")!.all === undefined));

  // 6. Announcement.
  let heard = 0;
  C.onNotice = () => heard++;
  check("普通成员不能发群公告", await C.setNotice("我发的").then(() => false, () => true));
  await forge(C, { type: "notice", text: "伪造的公告", ts: Date.now() });
  await settle();
  check("成员伪造的群公告被忽略", all.every((x) => !x.notice));
  await B.setNotice("  每周五下午发版，周四晚上冻结代码。 ");
  await waitFor(() => all.every((x) => !!x.notice?.text));
  check("管理员发群公告：所有人都有，写明是谁发的", all.every((x) => x.notice!.text === "每周五下午发版，周四晚上冻结代码。" && x.notice!.by === b.name) && heard === 1);
  check("发公告在群里留一行说明", A.messages.some((m) => m.kind === "system" && m.text === `{@${b.name}}发布了群公告`));
  check("公告太长会被拒绝", await A.setNotice("字".repeat(2001)).then(() => false, () => true));

  // 7. A member who joins later learns the announcement and the time limit; nobody else is told again.
  const noteCount = () => C.messages.filter((m) => m.kind === "system" && /公告|时限/.test(m.text)).length;
  const notes = noteCount();
  await B.add(d.name);
  await D.connect();
  await waitFor(() => !!D.notice?.text && D.editWindow === 120);
  check("后加入的成员能看到群公告和时限设置", D.notice?.text === A.notice!.text && D.notice?.by === b.name && D.editWindow === 120, JSON.stringify(D.notice));
  await settle();
  check("重发给新成员的公告和设置不再提醒老成员", heard === 1 && noteCount() === notes);

  // 8. Survives a restart.
  await A.flush();
  A.disconnect();
  const A2 = new VeilClient({ device: dA, room: ROOM });
  await A2.init();
  check("重新打开后公告、时限、撤回和编辑状态都还在", A2.notice?.text === B.notice!.text && A2.editWindow === 120 && A2.messages.find((m) => m.id === id)?.recalled === true && find(A2, "@所有人 明天十点开会")?.all === true);
  await A2.connect();
  await A2.setNotice("");
  await waitFor(() => [A2, B, C, D].every((x) => x.notice?.text === ""));
  check("撤下公告", [A2, B, C, D].every((x) => !x.notice?.text) && B.messages.some((m) => m.kind === "system" && m.text === `{@${a.name}}撤下了群公告`));

  const errs = [A, A2, B, C, D].flatMap((x) => x.errors);
  check("客户端无异常", errs.length === 0, errs.map(String).join("; "));
  for (const x of [A2, B, C, D]) x.disconnect();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
