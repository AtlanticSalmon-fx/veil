// Interface language: Chinese (the language the code is written in) and English.
//
// gettext-style: the Chinese sentence itself is the message id, so the code
// stays readable and a missing translation falls back to Chinese:
//
//   $t("发送")
//   $t("最多 {n} 台设备", { n: 5 })
//
// The same Chinese words sometimes need different English ("你" as subject or
// object): add a hint after "@@", which is never shown: $t("你@@宾语").
//
// English lives in src/shared/i18n/en.ts (server and src/client) and
// web/i18n/en.ts (the interface). tests/i18n.ts fails when a message used in
// the code has no English.

export type Lang = "zh" | "en";
export const LANGS: Lang[] = ["zh", "en"];
export type Params = Record<string, string | number>;
export type Entry = string | ((p: Params) => string);
export type Dict = Record<string, Entry>;

const dicts: Partial<Record<Lang, Dict>> = {};

/** Register translations (later calls add to earlier ones). */
export function addMessages(lang: Lang, dict: Dict) {
  dicts[lang] = { ...dicts[lang], ...dict };
}

const fill = (s: string, p?: Params) => (p ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in p ? String(p[k]) : m)) : s);

/** For an English entry that depends on a count: plural("n", "1 message", "{n} messages"). */
export const plural = (key: string, one: string, other: string): Entry => (p) => fill(Number(p[key]) === 1 ? one : other, p);

export function translate(lang: Lang, msg: string, p?: Params): string {
  const e = lang === "zh" ? undefined : dicts[lang]?.[msg];
  if (e === undefined) return fill(msg.split("@@")[0], p);
  return typeof e === "function" ? e(p ?? {}) : fill(e, p);
}

// Where the current language comes from. The web app points this at a Vue ref,
// so anything rendered with $t() updates when the language is switched. The
// server never uses it: there the language belongs to each request (see
// src/server/lang.ts).
let source: () => Lang = () => "zh";
export const setLangSource = (f: () => Lang) => void (source = f);
export const currentLang = (): Lang => source();

/** Translate into the current interface language. */
export const $t = (msg: string, p?: Params): string => translate(source(), msg, p);

export const isLang = (v: unknown): v is Lang => v === "zh" || v === "en";

/** The interface language for a list of preferred languages (navigator.languages, Accept-Language): the first one Veil has; anything else gets English. */
export function pickLang(preferred: readonly string[], fallback: Lang = "en"): Lang {
  for (const p of preferred) {
    const l = p.trim().toLowerCase();
    if (l.startsWith("zh")) return "zh";
    if (l.startsWith("en")) return "en";
  }
  return fallback;
}

/** Join names the way the language does: 甲、乙 / A, B. */
export const listJoin = (items: string[], lang: Lang = source()) => items.join(lang === "zh" ? "、" : ", "); // i18n-ignore
