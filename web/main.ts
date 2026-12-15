import { createApp } from "vue";
import "./styles.css";
import App from "./App.vue";
import { start, showError } from "./session.js";
import { w } from "./session/core.js";
import { setupApp } from "./notify.js";
import { setupViewport } from "./viewport.js";
import { setupA11y } from "./a11y.js";

// A page that started before a new release went live may ask for one of its
// files after the server has dropped it (the service worker keeps only the
// newest release). Start again on the new release, at most once a minute.
window.addEventListener("vite:preloadError", (e) => {
  const last = Number(sessionStorage.getItem("veil:reloaded") ?? 0);
  if (Date.now() - last < 60_000) return;
  e.preventDefault();
  sessionStorage.setItem("veil:reloaded", String(Date.now()));
  location.reload();
});
setupApp();
setupViewport();
createApp(App).mount("#app");
setupA11y();
start().catch((e) => {
  w.veilError = String(e);
  showError(e);
});
