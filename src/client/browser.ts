// Minimal browser UI: log in / register / recover, then a test chat room.
// Open /?room=demo (on http://localhost:8787 in dev: passkeys need a domain,
// not an IP address).
import { VeilClient } from "./veil.js";
import * as account from "./account.js";

const qs = new URLSearchParams(location.search);
const room = qs.get("room") ?? "demo";
const api = { baseUrl: location.origin };
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const val = (id: string) => $<HTMLInputElement>(id).value.trim();

let client: VeilClient | undefined;
(window as any).veilAccount = account;

function show(view: "authView" | "phraseView" | "unlockView" | "chatView") {
  for (const v of ["authView", "phraseView", "unlockView", "chatView"]) $(v).hidden = v !== view;
}

function showError(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  $("authError").textContent = msg;
  $("authError").hidden = false;
  (window as any).veilLastError = msg;
}

const guard = (fn: () => Promise<unknown>) => () => {
  $("authError").hidden = true;
  fn().catch(showError);
};

// ---- account -----------------------------------------------------------------

async function start() {
  const who = await account.me(api);
  if (!who) {
    show("authView");
    (window as any).veilReady = "auth";
    return;
  }
  const kp = await account.loadIdentity(who.name);
  if (!kp) {
    show("unlockView");
    $("unlock").onclick = guard(async () => {
      const keyPair = await account.unlockWithPhrase(val("unlockPhrase"), who.identityKey);
      await account.saveIdentity(who.name, keyPair);
      await openChat(who.name, keyPair);
    });
    (window as any).veilReady = "unlock";
    return;
  }
  await openChat(who.name, kp);
}

$("login").onclick = guard(async () => {
  await account.login(api);
  await start();
});

$("register").onclick = guard(async () => {
  const { name, keyPair, phrase } = await account.register(api, val("regName"));
  await account.saveIdentity(name, keyPair);
  $("phrase").innerHTML = "";
  for (const w of phrase.split(" ")) {
    const li = document.createElement("li");
    li.textContent = w;
    $("phrase").appendChild(li);
  }
  show("phraseView");
  (window as any).veilReady = "phrase";
  $<HTMLInputElement>("phraseSaved").onchange = (e) =>
    ($<HTMLButtonElement>("phraseDone").disabled = !(e.target as HTMLInputElement).checked);
  $("phraseDone").onclick = guard(async () => {
    $("phrase").innerHTML = ""; // don't leave it in the DOM
    await openChat(name, keyPair);
  });
});

$("recover").onclick = guard(async () => {
  const { name, keyPair } = await account.recover(api, val("recName"), val("recPhrase"));
  $<HTMLTextAreaElement>("recPhrase").value = "";
  await account.saveIdentity(name, keyPair);
  await openChat(name, keyPair);
});

$("logout").onclick = guard(async () => {
  client?.disconnect();
  client = undefined;
  await account.logout(api);
  location.reload();
});

// ---- chat --------------------------------------------------------------------

function render() {
  if (!client) return;
  $("who").textContent = `${client.name} @ ${room}`;
  $("state").textContent = client.state
    ? `epoch ${client.epoch} · 指纹 ${client.fingerprint} · 成员 ${client.members.join(", ")}${client.removed ? " · 已被移出" : ""}`
    : "未入群";
  $("log").innerHTML = "";
  for (const m of client.messages) {
    const li = document.createElement("li");
    li.textContent = `[e${m.epoch}] ${m.sender}: ${m.text}`;
    $("log").appendChild(li);
  }
}

async function openChat(name: string, identityKey: CryptoKeyPair) {
  show("chatView");
  const c = new VeilClient({ name, room, baseUrl: location.origin, identityKey, log: console.log });
  client = c;
  (window as any).veil = c;
  c.onMessage = render;
  c.onChange = render;
  await c.init();
  await c.connect();
  render();
  (window as any).veilReady = "chat";
}

const act = (fn: (c: VeilClient) => Promise<unknown>) => () => {
  if (!client) return;
  fn(client).then(render).catch((e) => alert(e.message));
};
$("create").onclick = act((c) => c.createGroup(room));
$("add").onclick = act((c) => c.add(val("addName")));
$("remove").onclick = act((c) => c.remove(val("addName")));
$("rotate").onclick = act((c) => c.rotate());
$("form").onsubmit = (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>("text");
  const v = input.value;
  input.value = "";
  act((c) => c.sendText(v))();
};

start().catch((e) => {
  (window as any).veilError = String(e);
  showError(e);
});
