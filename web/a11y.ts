// Keyboard and screen reader behaviour shared by every dialog (any `.overlay` on the page), so the
// eighteen dialog components do not each need their own copy:
//   - the panel inside is announced as a dialog (role, aria-modal, named after its heading);
//   - focus moves into it when it opens, Tab stays inside it, and focus goes back to whatever opened it;
//   - Escape closes it the same way a click outside does (the overlay's own @click.self decides,
//     so a dialog that must not close by accident, like a running summary, still does not).
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), summary';

type Open = { overlay: HTMLElement; opener: HTMLElement | null };
const stack: Open[] = [];
let seq = 0;

const visible = (el: HTMLElement) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
// In tab order, a group of radio buttons is one stop: the checked one (or the first).
const focusables = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    if (!visible(el)) return false;
    if (!(el instanceof HTMLInputElement) || el.type !== "radio" || !el.name) return true;
    const group = [...root.querySelectorAll<HTMLInputElement>(`input[type=radio][name="${CSS.escape(el.name)}"]`)];
    return el === (group.find((r) => r.checked) ?? group[0]);
  });
/** The last thing focused outside every dialog: where focus goes back to when a dialog closes. */
let lastOutside: HTMLElement | null = null;

function opened(overlay: HTMLElement) {
  if (stack.some((o) => o.overlay === overlay)) return;
  // A dialog may have focused its own text box before we see it, so use the last focus outside.
  stack.push({ overlay, opener: lastOutside });
  const panel = (overlay.firstElementChild as HTMLElement | null) ?? overlay;
  if (!panel.getAttribute("role") || panel.getAttribute("role") === "menu") panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  if (!panel.hasAttribute("aria-label") && !panel.hasAttribute("aria-labelledby")) {
    const h = panel.querySelector<HTMLElement>("h1, h2, h3, h4");
    if (h) {
      h.id ||= `dlg-title-${++seq}`;
      panel.setAttribute("aria-labelledby", h.id);
    }
  }
  if (!panel.hasAttribute("tabindex")) panel.tabIndex = -1;
  // Let the component's own onMounted focus (a search box, say) run first.
  requestAnimationFrame(() => {
    if (!overlay.isConnected || overlay.contains(document.activeElement)) return;
    panel.focus({ preventScroll: true });
  });
}

function closed(overlay: HTMLElement) {
  const i = stack.findIndex((o) => o.overlay === overlay);
  if (i < 0) return;
  const [o] = stack.splice(i, 1);
  // Only take focus back if it was lost with the dialog (not if the user already moved on).
  const a = document.activeElement;
  if (o.opener?.isConnected && (!a || a === document.body || !a.isConnected)) o.opener.focus({ preventScroll: true });
}

const overlaysIn = (n: Node): HTMLElement[] =>
  n instanceof HTMLElement ? [...(n.matches(".overlay") ? [n] : []), ...n.querySelectorAll<HTMLElement>(".overlay")] : [];

export function setupA11y() {
  document.addEventListener("focusin", (e) => {
    const t = e.target as HTMLElement;
    if (t instanceof HTMLElement && !t.closest(".overlay")) lastOutside = t;
  }, true);
  new MutationObserver((records) => {
    for (const r of records) {
      r.removedNodes.forEach((n) => overlaysIn(n).forEach(closed));
      r.addedNodes.forEach((n) => overlaysIn(n).forEach(opened));
    }
    // A dialog can also leave with its parent component; drop anything no longer on the page.
    for (const o of [...stack]) if (!o.overlay.isConnected) closed(o.overlay);
  }).observe(document.body, { childList: true, subtree: true });
  document.querySelectorAll<HTMLElement>(".overlay").forEach(opened);

  // On window, so it runs last: a dialog that handles a key itself and stops it (the image viewer's
  // Escape closes the picture, not the panel) wins.
  window.addEventListener("keydown", (e) => {
    const top = stack[stack.length - 1]?.overlay;
    if (!top?.isConnected) return;
    if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented) {
      // A dialog that already handles Escape itself has closed or is closing; a second close is harmless,
      // but skip it when the key came from a native control that uses Escape (an open <select>).
      if ((e.target as HTMLElement)?.tagName === "SELECT") return;
      top.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return;
    }
    if (e.key !== "Tab") return;
    const items = focusables(top);
    if (!items.length) return e.preventDefault();
    const first = items[0], last = items[items.length - 1];
    const a = document.activeElement as HTMLElement | null;
    if (!a || !top.contains(a)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && a === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && a === last) {
      e.preventDefault();
      first.focus();
    }
  });
}
