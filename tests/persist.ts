// Reading every saved room at start (loadRooms, used by the web app's
// openLocal): each room gets its own saved state and history, in order,
// whatever its id looks like. No server, no browser.
// Run: npx tsx tests/persist.ts
import { MemoryStore } from "../src/client/store.js";
import { loadRooms, msgKey } from "../src/client/persist.js";
import type { ChatMessage } from "../src/client/messages.js";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : `\n    ${detail}`}`);
  if (!ok) failed++;
};

const msg = (room: string, seq: number) => ({ id: `${seq}.m${seq}`, seq, sender: "a", ts: seq, kind: "text", text: `${room} ${seq}` }) as unknown as ChatMessage;

const store = new MemoryStore();
const rooms = ["r1", "r10", "r2", "odd:id", "odd"];
for (const r of rooms) {
  await store.put(`room:${r}`, { since: 0, name: `group ${r}` });
  // Put in out of order: they must come back by seq.
  for (const s of [3, 1, 12, 2]) await store.put(msgKey(r, msg(r, s)), msg(r, s));
}
// History imported from another device for a room not saved here yet.
await store.put(msgKey("later", msg("later", 1)), msg("later", 1));
// Other keys with similar prefixes are not rooms.
await store.put("ui:rooms", []);
await store.put("roomx", 1);

const got = await loadRooms(store);
check("every saved room, nothing else", [...got.keys()].sort().join(",") === [...rooms].sort().join(","), [...got.keys()].join(","));
for (const r of rooms) {
  const l = got.get(r);
  check(`${r}: its saved state`, (l?.saved as { name?: string } | undefined)?.name === `group ${r}`);
  const seqs = l?.messages.map((m) => m.seq).join(",");
  const own = l?.messages.every((m) => (m as unknown as { text: string }).text.startsWith(`${r} `));
  check(`${r}: its own history, in order`, seqs === "1,2,3,12" && !!own, `${seqs}`);
}
check("an empty store", (await loadRooms(new MemoryStore())).size === 0);

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
