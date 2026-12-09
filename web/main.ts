import { createApp } from "vue";
import "./styles.css";
import "./styles-b.css";
if (localStorage.veilLook) document.documentElement.dataset.look = localStorage.veilLook;
import App from "./App.vue";
import { start, showError } from "./session.js";
import { setupApp } from "./notify.js";

setupApp();
createApp(App).mount("#app");
start().catch((e) => {
  (window as any).veilError = String(e);
  showError(e);
});
