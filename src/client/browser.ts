// Minimal browser UI for the PoC. Open /?name=alice&room=demo in three tabs.
import { VeilClient } from "./veil.js";

const qs = new URLSearchParams(location.search);
const name = qs.get("name") ?? `user-${Math.random().toString(36).slice(2, 6)}`;
const room = qs.get("room") ?? "demo";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const client = new VeilClient({ name, room, baseUrl: location.origin, log: console.log });
(window as any).veil = client;

function render() {
  $("who").textContent = `${name} @ ${room}`;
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
client.onMessage = render;
client.onChange = render;

const act = (fn: () => Promise<unknown>) => () => fn().then(render).catch((e) => alert(e.message));
$("create").onclick = act(() => client.createGroup(room));
$("add").onclick = act(() => client.add(($("addName") as HTMLInputElement).value));
$("remove").onclick = act(() => client.remove(($("addName") as HTMLInputElement).value));
$("rotate").onclick = act(() => client.rotate());
$("form").onsubmit = (e) => {
  e.preventDefault();
  const input = $("text") as HTMLInputElement;
  const v = input.value;
  input.value = "";
  act(() => client.sendText(v))();
};

(async () => {
  await client.init();
  await client.connect();
  render();
  (window as any).veilReady = true;
})().catch((e) => {
  (window as any).veilError = String(e);
  $("state").textContent = "启动失败: " + e;
});
