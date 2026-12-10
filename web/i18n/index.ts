// The interface language: follows the browser unless the person picked one
// (remembered in this browser). See src/shared/i18n/index.ts for how messages
// are written.
import { ref } from "vue";
import { addMessages, isLang, pickLang, setLangSource, type Lang } from "../../src/shared/i18n/index.js";
import en from "../../src/shared/i18n/en.js";
import enWeb from "./en.js";

export { $t, listJoin, type Lang } from "../../src/shared/i18n/index.js";

addMessages("en", en);
addMessages("en", enWeb);

const KEY = "veil:lang";
// Tests load some of these modules in Node, where there is no page: Chinese, as written.
const PAGE = typeof document !== "undefined";
const browserLang = (): Lang => (!PAGE ? "zh" : pickLang(navigator.languages?.length ? navigator.languages : [navigator.language ?? ""]));
const saved = (): Lang | "" => {
  try {
    const v = localStorage.getItem(KEY);
    return isLang(v) ? v : "";
  } catch {
    return "";
  }
};

/** What the person picked: "" follows the browser. */
export const langChoice = ref<Lang | "">(saved());
/** The language on screen. */
export const lang = ref<Lang>(langChoice.value || browserLang());
setLangSource(() => lang.value);

/** For dates and times: the interface language, not the browser's. */
export const locale = () => (lang.value === "zh" ? "zh-CN" : "en");

function apply() {
  if (!PAGE) return;
  document.documentElement.lang = lang.value === "zh" ? "zh-CN" : "en";
  // The server words its error messages in this language (src/server/lang.ts).
  document.cookie = `veil_lang=${lang.value}; path=/; max-age=31536000; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`;
  // The service worker has no page to ask when it shows "new message" on its own.
  if ("caches" in window) caches.open("veil-prefs").then((c) => c.put("/lang", new Response(lang.value))).catch(() => {});
}

export function setLang(choice: Lang | "") {
  langChoice.value = choice;
  try {
    if (choice) localStorage.setItem(KEY, choice);
    else localStorage.removeItem(KEY);
  } catch {}
  lang.value = choice || browserLang();
  apply();
}

apply();
