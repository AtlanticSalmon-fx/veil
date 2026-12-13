// The about page (web/about.html) has both languages in it; html[lang] picks
// which one shows. Same choice as the app: what the reader picked in this
// browser (localStorage "veil:lang", the language menu in the app), else the
// browser's language. Picking one here is remembered for the app too.
import { isLang, pickLang, type Lang } from "../../src/shared/i18n/index.js";

const KEY = "veil:lang";
const saved = (): Lang | null => {
  try {
    const v = localStorage.getItem(KEY);
    return isLang(v) ? v : null;
  } catch {
    return null;
  }
};
const browser = (): Lang => pickLang(navigator.languages?.length ? navigator.languages : [navigator.language ?? ""]);

function show(lang: Lang) {
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  for (const [id, l] of [["langZh", "zh"], ["langEn", "en"]] as const) document.getElementById(id)?.setAttribute("aria-pressed", String(l === lang));
}

function pick(lang: Lang) {
  try {
    localStorage.setItem(KEY, lang);
  } catch {}
  document.cookie = `veil_lang=${lang}; path=/; max-age=31536000; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`;
  show(lang);
}

show(saved() ?? browser());
document.getElementById("langZh")?.addEventListener("click", () => pick("zh"));
document.getElementById("langEn")?.addEventListener("click", () => pick("en"));
