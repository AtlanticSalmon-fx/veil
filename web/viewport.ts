// Phones: keep the chat inside what is actually visible when the on-screen
// keyboard is up (docs/mobile-audit.md, M1 and M6).
//
// Android Chrome shrinks the page itself (interactive-widget=resizes-content in
// index.html), and nothing more is needed there. iOS ignores that and lays the
// keyboard over the page, then scrolls the whole page up to show the focused
// field, which pushes the top bar off the screen. So here the visible height
// is copied into --app-h (the chat shell and the sheets use it as their
// height) and the page is put back at the top.
//
// html.kb is set while the keyboard is up: the chat hides its pin and notice
// bars then, to leave room for messages.

/** Less than this is a toolbar hiding or showing, not a keyboard. */
const KEYBOARD_MIN = 120;

export function setupViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  // The tallest the visible area has been at this width: the height without a keyboard.
  let full = vv.height;
  let width = vv.width;
  const update = () => {
    if (vv.scale > 1.01) return; // pinch-zoomed: the visible area is smaller, the page is not
    if (Math.abs(vv.width - width) > 1) {
      // Rotated, or the window was resized: start again.
      width = vv.width;
      full = vv.height;
    }
    full = Math.max(full, vv.height);
    root.style.setProperty("--app-h", `${Math.round(vv.height)}px`);
    root.classList.toggle("kb", full - vv.height > KEYBOARD_MIN);
    // iOS scrolled the page to reveal the field; with the shell now as tall
    // as the visible area there is nothing to reveal.
    if (document.querySelector(".shell") && (window.scrollY || vv.offsetTop)) window.scrollTo(0, 0);
  };
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
  update();
}

/** Touch screens: Enter is a new line (there is no Shift+Enter), sending is the button. */
export const enterSends = () => !window.matchMedia("(pointer: coarse)").matches;
