import { createApp } from "vue";
import App from "./App.vue";
import { start, showError } from "./session.js";

createApp(App).mount("#app");
start().catch((e) => {
  (window as any).veilError = String(e);
  showError(e);
});
