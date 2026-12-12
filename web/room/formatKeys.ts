// Formatting from the keyboard in the message box: Ctrl/Cmd+B, I and E put
// the marks for bold, italic and code around the selection (or take them
// off). There is no toolbar: formatting is typed, as Markdown.
import { nextTick, type Ref } from "vue";

const MARKS: Record<string, string> = { b: "**", i: "*", e: "`" };

export function useFormatKeys(text: Ref<string>, input: Ref<HTMLTextAreaElement | undefined>) {
  /** True when the key was one of ours (and has been handled). */
  function formatKey(e: KeyboardEvent): boolean {
    const mark = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey ? MARKS[e.key.toLowerCase()] : undefined;
    const el = input.value;
    if (!mark || !el || e.isComposing) return false;
    e.preventDefault();
    const a = el.selectionStart ?? 0;
    const b = el.selectionEnd ?? a;
    const v = text.value;
    const n = mark.length;
    let from = a;
    let to = b;
    if (v.slice(a - n, a) === mark && v.slice(b, b + n) === mark) {
      // Already marked: take the marks off.
      text.value = v.slice(0, a - n) + v.slice(a, b) + v.slice(b + n);
      from = a - n;
      to = b - n;
    } else {
      text.value = v.slice(0, a) + mark + v.slice(a, b) + mark + v.slice(b);
      from = a + n;
      to = b + n;
    }
    void nextTick(() => el.setSelectionRange(from, to));
    return true;
  }
  return { formatKey };
}
