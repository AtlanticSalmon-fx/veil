// Colours for code blocks ("```js"). Loaded only when a message with a code
// block in a known language is first drawn (MessageText.vue), so chats
// without code never fetch it.
//
// lowlight (highlight.js underneath) gives the result as a tree of spans
// with class names, not as HTML: MessageText builds the elements itself.
import { common, createLowlight } from "lowlight";

const low = createLowlight(common);

/** One piece of highlighted code: text, or a span with class names around more pieces. */
export type Piece = { type: "text"; value: string } | { type: "element"; properties?: { className?: unknown }; children: Piece[] } | { type: string };

/** The code as coloured pieces; null when the language is not one we know (it is shown plain). */
export function highlight(lang: string, code: string): Piece[] | null {
  try {
    if (!low.registered(lang)) return null;
    return low.highlight(lang, code).children as Piece[];
  } catch {
    return null;
  }
}
