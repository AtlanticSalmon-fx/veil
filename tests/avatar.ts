// Avatars (src/shared/avatar.ts, src/server/avatars.ts, VeilDevice / VeilClient).
//   - a member's avatar is encrypted in the client; the server stores a
//     fixed-size blob it cannot open, and the key travels with the display
//     name inside MLS
//   - members who join later get it too; a new avatar replaces the old one
//   - a group's avatar: owner and admins only, on the server and in the client
// Run: npm run dev  (in another shell), then npm run test:avatar
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { AVATAR_BLOB_BYTES, AVATAR_MAX_BYTES, avatarMime, cleanAvatar } from "../src/shared/avatar.ts";
import { encryptAvatar } from "../src/client/avatar.ts";
import { toB64 } from "../src/shared/b64.ts";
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

/** Bytes that start like a PNG / JPEG, with a recognisable middle. */
const png = (fill: number, n = 900) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(n).fill(fill)]);
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const rawBlob = (id: string) => fetch(`${BASE}/api/avatars/${id}`);
const sys = (c: VeilClient) => c.messages.filter((m) => m.kind === "system").map((m) => m.text);

async function main() {
  // 1. Helpers.
  const good = { id: "A".repeat(22), key: toB64(new Uint8Array(32)), iv: toB64(new Uint8Array(12)), size: 1234 };
  check(
    "收到的头像信息只认规定的形状",
    JSON.stringify(cleanAvatar({ ...good, extra: 1 })) === JSON.stringify(good) &&
      !cleanAvatar({ ...good, id: "../x" }) && !cleanAvatar({ ...good, key: "AAAA" }) && !cleanAvatar({ ...good, size: AVATAR_MAX_BYTES + 1 }) && !cleanAvatar(null) && !cleanAvatar("x"),
  );
  check(
    "只认 JPEG / PNG / WebP 开头的图片（SVG 等一律不显示）",
    avatarMime(png(1)) === "image/png" && avatarMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1])) === "image/jpeg" &&
      avatarMime(new TextEncoder().encode("RIFF____WEBPVP8 ")) === "image/webp" && avatarMime(new TextEncoder().encode("<svg xmlns=...>")) === null,
  );
  const tooBig = await encryptAvatar(png(1, AVATAR_MAX_BYTES)).then(() => false, () => true);
  const notImage = await encryptAvatar(new TextEncoder().encode("<svg onload=alert(1)>")).then(() => false, () => true);
  check("太大的、不是图片的不会被加密上传", tooBig && notImage);

  const [a, b, c] = [await person(), await person(), await person()];
  const storeA = new MemoryStore();
  const [dA, dB, dC] = [deviceFor(a, storeA), deviceFor(b), deviceFor(c)];
  for (const d of [dA, dB, dC]) await d.init();
  const ROOM = await dA.createRoom();
  const [A, B, C] = [dA, dB, dC].map((device) => new VeilClient({ device, room: ROOM }));
  for (const x of [A, B, C]) await x.init();
  await A.connect();
  await A.createGroup("头像测试");
  await A.add(b.name);
  await B.connect();
  await waitFor(() => !!B.state);

  // 2. A member's avatar reaches the group; the server cannot read it.
  const pic1 = png(7);
  await dA.setProfile("小安");
  await dA.setAvatar(pic1);
  await A.syncProfile();
  await waitFor(() => !!B.avatarOf(a.name));
  const ref1 = B.avatarOf(a.name)!;
  check("设了头像：群成员收到头像的位置和密钥", !!ref1 && ref1.id === dA.profile.avatar?.id && B.displayName(a.name) === "小安");
  const got1 = await dB.fetchAvatar(ref1);
  check("成员能下载并解开，内容一致", same(got1.bytes, pic1) && got1.mime === "image/png");
  const blob1 = new Uint8Array(await (await rawBlob(ref1.id)).arrayBuffer());
  const hay = Buffer.from(blob1).toString("latin1");
  check(
    "服务器上是固定大小的密文，里面找不到图片内容",
    blob1.length === AVATAR_BLOB_BYTES && !hay.includes("\x07".repeat(16)) && !hay.includes("PNG"),
    `${blob1.length} 字节`,
  );
  check("下载头像不需要登录（服务器不知道谁在看谁的头像）", (await rawBlob(ref1.id)).status === 200);
  const wrongKey = await dB.fetchAvatar({ ...ref1, key: toB64(new Uint8Array(32)) }).then(() => false, () => true);
  check("密钥不对就解不开", wrongKey);

  // 3. Someone who joins later gets it too.
  await A.add(c.name);
  await C.connect();
  await waitFor(() => !!C.state && !!C.avatarOf(a.name));
  check("后进群的成员也能拿到头像", C.avatarOf(a.name)?.id === ref1.id && same((await dC.fetchAvatar(C.avatarOf(a.name)!)).bytes, pic1));

  // 4. A new avatar replaces the old one, here and on the server.
  const pic2 = png(9, 2000);
  await dA.setAvatar(pic2);
  await A.syncProfile();
  await waitFor(() => !!B.avatarOf(a.name) && B.avatarOf(a.name)!.id !== ref1.id);
  const ref2 = B.avatarOf(a.name)!;
  check("换头像：成员收到新的，内容是新图", ref2.id !== ref1.id && same((await dB.fetchAvatar(ref2)).bytes, pic2));
  check("旧头像的密文从服务器删掉了", (await rawBlob(ref1.id)).status === 404);
  check("换头像不改显示名", B.displayName(a.name) === "小安" && dA.profile.name === "小安");

  // 5. Changing the name keeps the avatar; removing the avatar keeps the name.
  await dA.setProfile("安安");
  await A.syncProfile();
  await waitFor(() => B.displayName(a.name) === "安安");
  check("改显示名不丢头像", B.avatarOf(a.name)?.id === ref2.id);
  await dA.setAvatar(null);
  await A.syncProfile();
  await waitFor(() => !B.avatarOf(a.name));
  check("去掉头像：成员那边回到自动头像，服务器上的也删了", !B.avatarOf(a.name) && B.displayName(a.name) === "安安" && (await rawBlob(ref2.id)).status === 404);

  // 6. The server only takes blobs of the one size, from logged-in members.
  const post = (p: Person, body: Uint8Array, q = "") =>
    p.http.fetch(`${BASE}/api/avatars${q}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body });
  check("大小不对的上传被拒绝", (await post(b, new Uint8Array(1000))).status === 400 && (await post(b, new Uint8Array(AVATAR_BLOB_BYTES + 1))).status === 400);
  const anon = await fetch(`${BASE}/api/avatars`, { method: "POST", body: new Uint8Array(AVATAR_BLOB_BYTES) });
  check("没登录不能上传", anon.status === 401, String(anon.status));

  // 7. The group's avatar: owner and admins.
  const gpic = png(3, 1500);
  await A.setGroupAvatar(gpic);
  await waitFor(() => !!B.groupAvatar && !!C.groupAvatar);
  check("群主设了群头像：成员收到并能解开", !!B.groupAvatar && same((await dB.fetchAvatar(B.groupAvatar!)).bytes, gpic));
  check("群里有一条提示", sys(B).some((t) => t.includes("换了群头像")), sys(B).join(" | "));
  const gref = B.groupAvatar!;
  const refused = await B.setGroupAvatar(png(4)).then(() => false, () => true);
  const refusedByServer = (await post(b, new Uint8Array(AVATAR_BLOB_BYTES), `?room=${ROOM}`)).status;
  check("普通成员不能换群头像（客户端和服务器都拒绝）", refused && refusedByServer === 403, String(refusedByServer));
  // A member who skips the client check: the others ignore it.
  const forged = { id: "B".repeat(22), key: toB64(new Uint8Array(32)), iv: toB64(new Uint8Array(12)), size: 10 };
  await (B as any).enqueue(() => (B as any).sendAppNow({ type: "meta", name: B.groupName, ts: Date.now(), avatar: forged }));
  await B.sendText("之后");
  await waitFor(() => A.messages.some((m) => m.text === "之后") && C.messages.some((m) => m.text === "之后"));
  check("普通成员绕过检查发来的群头像，其他人不认", A.groupAvatar?.id === gref.id && C.groupAvatar?.id === gref.id);
  check("群主的群头像还在服务器上", (await rawBlob(gref.id)).status === 200);

  // 8. Renaming the group (anyone) keeps its avatar.
  await B.rename("头像测试二");
  await waitFor(() => A.groupName === "头像测试二");
  check("改群名不丢群头像", A.groupAvatar?.id === gref.id && C.groupAvatar?.id === gref.id);

  // 9. A member who joins later gets the group's avatar and everyone's.
  await dB.setAvatar(png(5));
  await B.syncProfile();
  await waitFor(() => !!A.avatarOf(b.name));
  const d = await person();
  const dD = deviceFor(d);
  await dD.init();
  const D = new VeilClient({ device: dD, room: ROOM });
  await D.init();
  await A.add(d.name);
  await D.connect();
  await waitFor(() => !!D.state && !!D.groupAvatar && !!D.avatarOf(b.name), 20000);
  check("后进群的成员：拿到群头像和其他成员的头像", D.groupAvatar?.id === gref.id && D.avatarOf(b.name)?.id === B.avatarOf(b.name)?.id && D.groupName === "头像测试二");
  check("后进群的成员不会看到「换了群头像」的旧提示", !sys(D).some((t) => t.includes("群头像")), sys(D).join(" | "));

  // 10. Saved on the device, and part of what a new device of mine is handed.
  await A.flush();
  const A2 = new VeilClient({ device: dA, room: ROOM });
  A.disconnect();
  await A2.init();
  check("重新打开后头像还在", A2.groupAvatar?.id === gref.id && A2.avatarOf(b.name)?.id === B.avatarOf(b.name)?.id);
  await A2.sendText("x").catch(() => {});
  const hist = await dA.exportHistory("测试设备");
  const hr = hist.rooms.find((r) => r.id === ROOM);
  check(
    "交给新设备的历史记录里带着成员头像和群头像",
    hr?.avatar?.id === gref.id && !!hr?.profiles?.some((p) => p[0] === b.name && p[2]?.id === B.avatarOf(b.name)?.id),
    JSON.stringify(hr?.profiles),
  );

  // 11. Taking the group's avatar away.
  await A2.connect();
  await waitFor(() => A2.connected);
  await A2.setGroupAvatar(null);
  await waitFor(() => !B.groupAvatar);
  check("去掉群头像：成员那边没有了，服务器上的也删了", !B.groupAvatar && !D.groupAvatar && (await rawBlob(gref.id)).status === 404 && sys(B).some((t) => t.includes("去掉了群头像")));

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
