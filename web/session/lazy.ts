// Which rooms this browser stays connected to (see ../session.ts and
// src/client/lazy.ts): the one on screen, a few recently used ones, and for
// a moment any room that has something new. The Sync socket (sync.ts) says
// when that is.
import { LazyRooms } from "../../src/client/lazy.js";
import { device, rooms } from "./core.js";

export const lazy = new LazyRooms({
  heads: () => device!.roomHeads(),
  get: (id) => rooms.get(id)?.client,
  all: function* () {
    for (const r of rooms.values()) yield r.client;
  },
  log: (...a) => console.debug(...a),
});
