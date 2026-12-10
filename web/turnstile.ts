import { $t } from "./i18n/index.js";
// Cloudflare Turnstile on the register page (only where the deployment set
// it up: registrationInfo().turnstile is its site key). The script is loaded
// on demand from Cloudflare, so a deployment without Turnstile never fetches it.
declare global {
  interface Window {
    turnstile?: {
      render(el: HTMLElement, o: Record<string, unknown>): string;
      reset(id?: string): void;
      remove(id?: string): void;
    };
  }
}

const SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let loading: Promise<void> | undefined;

function load(): Promise<void> {
  return (loading ??= new Promise<void>((resolve, reject) => {
    if (window.turnstile) return resolve();
    const s = document.createElement("script");
    s.src = SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => ((loading = undefined), reject(new Error($t("人机验证加载失败，请检查网络后刷新"))));
    document.head.appendChild(s);
  }));
}

/** Show the widget in `el`; `onToken` gets each token ("" when it expires). Returns a reset function. */
export async function mountTurnstile(el: HTMLElement, siteKey: string, onToken: (t: string) => void): Promise<{ reset(): void; remove(): void }> {
  await load();
  const ts = window.turnstile!;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const id = ts.render(el, {
    sitekey: siteKey,
    action: "register",
    theme: dark ? "dark" : "light",
    language: "zh-cn",
    callback: (t: string) => onToken(t),
    "expired-callback": () => onToken(""),
    "error-callback": () => onToken(""),
  });
  return { reset: () => (onToken(""), ts.reset(id)), remove: () => ts.remove(id) };
}
