// The back button (Android), the back swipe (iOS) and the browser's back
// arrow close what is open on top: a sheet, a side panel, then the chat
// itself, back to the list. Without this they leave Veil altogether
// (docs/mobile-audit.md, M2).
//
// Each open thing is a "layer": opening one adds a history entry, going back
// closes the top layer, and closing a layer in the page (its X button, a tap
// outside) takes its history entry away again. Nothing about the layer is
// put in the URL.
import { onScopeDispose, watch, type WatchSource } from "vue";

type Layer = { close: () => void };
const stack: Layer[] = [];
/** history.go() calls of our own that have not landed yet. */
let moving = 0;
/** Layers opened while one of those is under way: their entries are added once it lands. */
let waiting = 0;

/** Each entry remembers how many layers were open when it was added. */
const depthHere = () => (history.state as { veilLayer?: number } | null)?.veilLayer;
const push = (depth: number) => history.pushState({ ...(history.state ?? {}), veilLayer: depth }, "");
const stamp = (depth: number) => history.replaceState({ ...(history.state ?? {}), veilLayer: depth }, "");
// The entry the page was opened on has nothing open. (After a reload inside a
// layer the entry says otherwise, and the layers are gone: start again.)
stamp(0);
// A link opened in this tab (#g=…, #verify=…) adds an entry of its own, with
// no number: it gets the number of what is open now, so that coming back to
// it later closes nothing by mistake. In the capture phase, to run before the
// handlers that act on the link (they may open a layer).
window.addEventListener("hashchange", () => depthHere() === undefined && stamp(stack.length - waiting), { capture: true });

function go(n: number) {
  moving++;
  history.go(n);
}

// Wherever a move through history lands (the back button, or our own tidying
// up), what is open is made to match the entry: layers above it are closed,
// and an entry left over from a layer that is gone is stepped back over.
window.addEventListener("popstate", () => {
  if (moving > 0) moving--;
  let depth = depthHere();
  if (depth === undefined) stamp((depth = stack.length - waiting)); // not one of ours: leave things as they are
  while (stack.length - waiting > depth) stack.pop()!.close();
  if (moving > 0) return;
  const have = stack.length - waiting;
  if (depth > have) return go(have - depth);
  for (; waiting > 0; waiting--) push(stack.length - waiting + 1);
});

function open(layer: Layer) {
  stack.push(layer);
  // An entry added now would be the one a pending history.go() walks away from.
  if (moving > 0) waiting++;
  else push(stack.length);
}

/** Closed from the page: drop its history entry, and those of anything opened above it. */
function closed(layer: Layer) {
  const i = stack.indexOf(layer);
  if (i < 0) return; // closed by going back: the entry is already gone
  let n = stack.length - i;
  stack.length = i;
  // Layers still waiting for their entry have none to take away.
  const unpushed = Math.min(waiting, n);
  waiting -= unpushed;
  n -= unpushed;
  if (n) go(-n);
}

/**
 * Tie something that opens and closes to the back button. `isOpen` is what
 * shows it; `close` hides it. Call from a component's setup (or anywhere
 * with an effect scope).
 */
export function backCloses(isOpen: WatchSource<unknown>, close: () => void) {
  const layer: Layer = { close };
  const stop = watch(
    isOpen,
    (now, before) => {
      if (!!now === !!before) return;
      if (now) open(layer);
      else closed(layer);
    },
    { immediate: true, flush: "sync" },
  );
  onScopeDispose(() => {
    stop();
    closed(layer);
  });
}

/** For tests and debugging: how many layers are open. */
export const layerCount = () => stack.length;
