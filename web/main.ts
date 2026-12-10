import { createApp } from "vue";
import "./styles.css";
import App from "./App.vue";
import { start, showError } from "./session.js";
import { setupApp } from "./notify.js";
import { setupViewport } from "./viewport.js";

setupApp();
setupViewport();
createApp(App).mount("#app");
start().catch((e) => {
  (window as any).veilError = String(e);
  showError(e);
});
