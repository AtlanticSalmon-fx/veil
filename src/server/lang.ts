// The language of what the server says to a person: error messages, mostly.
//
// The web app keeps the interface language in a `veil_lang` cookie (it holds
// "zh" or "en" and nothing else), so every request and WebSocket carries it.
// Without the cookie the browser's Accept-Language decides; with neither
// (scripts, tests) it is Chinese, the language the messages are written in.
import { addMessages, isLang, pickLang, translate, type Lang, type Params } from "../shared/i18n/index.js";
import en from "../shared/i18n/en.js";

addMessages("en", en);

type Headers = (name: string) => string | null | undefined;

export function langOfHeaders(header: Headers): Lang {
  const cookie = /(?:^|;\s*)veil_lang=(\w+)/.exec(header("cookie") ?? "")?.[1];
  if (isLang(cookie)) return cookie;
  const accept = (header("accept-language") ?? "")
    .split(",")
    .map((s) => s.split(";")[0].trim())
    .filter((s) => s && s !== "*");
  return pickLang(accept, "zh");
}

/** What a deployment says when there is nobody to ask (alerts sent to the deployer): VEIL_LANG, Chinese by default. */
export const deployLang = (env: { VEIL_LANG?: string }): Lang => (isLang(env.VEIL_LANG) ? env.VEIL_LANG : "zh");

export const langOf = (req: Request): Lang => langOfHeaders((n) => req.headers.get(n));

export type Who = Lang | Request | { req: { header(name: string): string | undefined } };

/** Translate for whoever made this request (a Hono context, a Request, or a language). */
export function tr(who: Who, msg: string, p?: Params): string {
  const lang = typeof who === "string" ? who : who instanceof Request ? langOf(who) : langOfHeaders((n) => who.req.header(n));
  return translate(lang, msg, p);
}
