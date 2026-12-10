import { createApp } from "vue";
import "./styles.css";
import App from "./App.vue";
import { start, showError } from "./session.js";
import { setupApp } from "./notify.js";
import { setupViewport } from "./viewport.js";
import { setupA11y } from "./a11y.js";

setupApp();
setupViewport();
createApp(App).mount("#app");
setupA11y();
start().catch((e) => {
  (window as any).veilError = String(e);
  showError(e);
});
