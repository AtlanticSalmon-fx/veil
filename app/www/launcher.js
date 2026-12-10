// Veil App 的启动页：让人填自己团队的服务器地址，确认那里是 Veil，然后把整个
// 窗口交给那台服务器上的网页版。之后登录、密钥、聊天都在那个网址下进行，和在
// 浏览器里打开完全一样；App 本身不带聊天界面，所以不用跟着每台服务器的版本走。
//
// 在 App 里（Capacitor）地址由原生的 VeilShell 插件保存，它同时规定窗口只能
// 打开这一个地址，其他链接一律交给系统浏览器。在普通浏览器里打开本页（开发、
// 自动测试）时退回 localStorage 和 fetch。
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const cap = window.Capacitor;
  const native = !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
  const KEY = "veil:server";
  const TIMEOUT_MS = 10000;

  const shell = native
    ? {
        get: async () => (await cap.nativePromise("VeilShell", "getServer", {}))?.url || "",
        set: (url) => cap.nativePromise("VeilShell", "setServer", { url }),
        clear: () => cap.nativePromise("VeilShell", "clearServer", {}),
      }
    : {
        get: async () => localStorage.getItem(KEY) || "",
        set: async (url) => localStorage.setItem(KEY, url),
        clear: async () => localStorage.removeItem(KEY),
      };

  /** 用户填的东西 -> "https://主机[:端口]"；填得不对就抛出给人看的话。 */
  function normalize(input) {
    let s = String(input || "").trim();
    if (!s) throw new Error("先填上地址");
    if (/^http:\/\//i.test(s)) throw new Error("只支持 https 地址");
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "https://" + s;
    let u;
    try {
      u = new URL(s);
    } catch {
      throw new Error("这不像一个网址，检查一下有没有打错");
    }
    // 浏览器会把空格之类的字符转码后照收，这里只认正常的主机名（中文域名已被转成 xn-- 形式）。
    const hostOk = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(u.hostname) || /^\[[0-9a-f:.]+\]$/i.test(u.hostname);
    if (u.protocol !== "https:" || !hostOk || u.username || u.password) throw new Error("这不像一个网址，检查一下有没有打错");
    return u.origin;
  }

  const withTimeout = (p) =>
    Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("timeout")), TIMEOUT_MS))]);

  /** 那个地址上是不是 Veil：每个 Veil 服务器都有 /api/health，回答 {"ok":true}。 */
  async function probe(origin) {
    const url = origin + "/api/health";
    let status, data;
    try {
      if (native) {
        // 原生发请求：启动页和服务器不同源，网页里的 fetch 会被跨域规则拦下。
        const r = await withTimeout(
          cap.nativePromise("CapacitorHttp", "request", { url, method: "GET", connectTimeout: TIMEOUT_MS, readTimeout: TIMEOUT_MS }),
        );
        status = r.status;
        data = r.data;
      } else {
        const r = await withTimeout(fetch(url, { credentials: "omit", cache: "no-store" }));
        status = r.status;
        data = await r.text();
      }
    } catch {
      throw new Error("连不上这个地址。检查一下网络，还有地址有没有打错");
    }
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        data = null;
      }
    }
    if (data && typeof data === "object" && typeof data.ok === "boolean") {
      if (data.ok && status === 200) return;
      throw new Error("这台 Veil 服务器现在出了问题，过一会儿再试，或者告诉部署它的人");
    }
    throw new Error("这个地址上没有找到 Veil。确认一下是不是你们团队的 Veil 地址");
  }

  const setup = $("setup"), opening = $("opening"), input = $("server"), error = $("error");
  const connect = $("connect"), status = $("status"), retry = $("retry"), change = $("change");
  const host = (origin) => origin.replace(/^https:\/\//, "");

  function showSetup(prefill, message) {
    opening.hidden = true;
    setup.hidden = false;
    if (prefill) input.value = host(prefill);
    error.textContent = message || "";
    error.hidden = !message;
  }

  let attempt = 0;
  async function open(origin) {
    const mine = ++attempt;
    setup.hidden = true;
    opening.hidden = false;
    retry.hidden = true;
    status.textContent = `正在连接 ${host(origin)}…`;
    try {
      await probe(origin);
    } catch (e) {
      if (mine !== attempt) return;
      status.textContent = `${host(origin)}：${e.message}`;
      retry.hidden = false;
      retry.onclick = () => open(origin);
      return;
    }
    if (mine !== attempt) return; // 等的时候点了「更换服务器」
    location.replace(origin + "/");
  }

  setup.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    error.hidden = true;
    let origin;
    try {
      origin = normalize(input.value);
    } catch (e) {
      return showSetup("", e.message);
    }
    connect.disabled = true;
    connect.textContent = "正在连接…";
    try {
      await probe(origin);
      await shell.set(origin);
      location.replace(origin + "/");
    } catch (e) {
      showSetup("", e.message);
    } finally {
      connect.disabled = false;
      connect.textContent = "连接";
    }
  });

  change.addEventListener("click", async () => {
    attempt++;
    showSetup(await shell.get());
    input.focus();
  });

  (async () => {
    const saved = await shell.get().catch(() => "");
    // ?change：从 Veil 登录页点「更换服务器」回到这里。
    if (saved && !new URLSearchParams(location.search).has("change")) open(saved);
    else showSetup(saved);
  })();
})();
