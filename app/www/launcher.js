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

  // 启动页的文字：跟随手机的语言，中文显示中文，其他语言显示英文。进入服务器上的
  // 网页版之后，语言由网页版自己决定（那里可以手动切换）。
  const TEXT = {
    zh: {
      label: "你们团队的 Veil 地址",
      connect: "连接",
      connecting: "正在连接…",
      hint: "就是你们平时在浏览器里打开 Veil 的那个网址，由部署 Veil 的人提供。App 只连接你填的这台服务器。",
      retry: "重试",
      change: "更换服务器",
      empty: "先填上地址",
      httpsOnly: "只支持 https 地址",
      notUrl: "这不像一个网址，检查一下有没有打错",
      unreachable: "连不上这个地址。检查一下网络，还有地址有没有打错",
      broken: "这台 Veil 服务器现在出了问题，过一会儿再试，或者告诉部署它的人",
      notVeil: "这个地址上没有找到 Veil。确认一下是不是你们团队的 Veil 地址",
      opening: (host) => `正在连接 ${host}…`,
      failed: (host, why) => `${host}：${why}`,
      openLink: "打开",
      cancel: "取消",
      askNew: (h) => `这个链接来自 ${h} 上的 Veil。要连接这台服务器吗？`,
      askSwitch: (h, cur) => `这个链接来自 ${h}，App 现在连接的是 ${cur}。打开它会把 App 换到 ${h}：要在那里登录，通知也要重新打开。`,
    },
    en: {
      label: "Your team's Veil address",
      connect: "Connect",
      connecting: "Connecting…",
      hint: "The address you open Veil at in a browser. Whoever runs your Veil can tell you. The app connects only to the server you enter.",
      retry: "Retry",
      change: "Change server",
      empty: "Enter the address first",
      httpsOnly: "Only https addresses are supported",
      notUrl: "That doesn't look like a web address. Check for typos",
      unreachable: "Can't reach that address. Check your connection and the address",
      broken: "This Veil server is having trouble. Try again in a bit, or tell whoever runs it",
      notVeil: "No Veil found at that address. Check that it's your team's Veil address",
      opening: (host) => `Connecting to ${host}…`,
      failed: (host, why) => `${host}: ${why}`,
      openLink: "Open",
      cancel: "Cancel",
      askNew: (h) => `This link is from the Veil at ${h}. Connect to that server?`,
      askSwitch: (h, cur) => `This link is from ${h}, but the app is connected to ${cur}. Opening it switches the app to ${h}: you will sign in there and turn notifications on again.`,
    },
  };
  const prefers = (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ""])
    .map((l) => String(l).toLowerCase())
    .find((l) => l.startsWith("zh") || l.startsWith("en"));
  const LANG = prefers && prefers.startsWith("zh") ? "zh" : "en";
  const T = TEXT[LANG];
  document.documentElement.lang = LANG === "zh" ? "zh-CN" : "en";
  for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = T[el.dataset.i18n];
  const TIMEOUT_MS = 10000;

  const params = new URLSearchParams(location.search);
  const shell = native
    ? {
        // { url: 已保存的服务器, open: 从外面点进来、要在 App 里打开的链接（veilapp://open，见 MainActivity） }
        info: async () => (await cap.nativePromise("VeilShell", "getServer", {})) || {},
        get: async () => (await cap.nativePromise("VeilShell", "getServer", {}))?.url || "",
        set: (url) => cap.nativePromise("VeilShell", "setServer", { url }),
        clear: () => cap.nativePromise("VeilShell", "clearServer", {}),
      }
    : {
        info: async () => ({ url: localStorage.getItem(KEY) || "", open: params.get("open") || "" }),
        get: async () => localStorage.getItem(KEY) || "",
        set: async (url) => localStorage.setItem(KEY, url),
        clear: async () => localStorage.removeItem(KEY),
      };

  /** 用户填的东西 -> "https://主机[:端口]"；填得不对就抛出给人看的话。 */
  function normalize(input) {
    let s = String(input || "").trim();
    if (!s) throw new Error(T.empty);
    if (/^http:\/\//i.test(s)) throw new Error(T.httpsOnly);
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "https://" + s;
    let u;
    try {
      u = new URL(s);
    } catch {
      throw new Error(T.notUrl);
    }
    // 浏览器会把空格之类的字符转码后照收，这里只认正常的主机名（中文域名已被转成 xn-- 形式）。
    const hostOk = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(u.hostname) || /^\[[0-9a-f:.]+\]$/i.test(u.hostname);
    if (u.protocol !== "https:" || !hostOk || u.username || u.password) throw new Error(T.notUrl);
    return u.origin;
  }

  /**
   * 保存地址：原生那边先写好地址再回答。万一回答迟迟不来（曾在真机上卡在「正在连接…」），
   * 几秒后照样往下走；地址没存上的话，下次打开 App 会再问。
   */
  const settle = (p) => Promise.race([p, new Promise((ok) => setTimeout(ok, 4000))]);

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
      throw new Error(T.unreachable);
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
      throw new Error(T.broken);
    }
    throw new Error(T.notVeil);
  }

  const setup = $("setup"), opening = $("opening"), input = $("server"), error = $("error");
  const connect = $("connect"), status = $("status"), retry = $("retry"), change = $("change");
  const host = (origin) => origin.replace(/^https:\/\//, "");

  function showSetup(prefill, message) {
    opening.hidden = true;
    $("switch").hidden = true;
    setup.hidden = false;
    if (prefill) input.value = host(prefill);
    error.textContent = message || "";
    error.hidden = !message;
  }

  /**
   * 从外面点进来的 Veil 链接（群邀请、个人邀请、扫码加设备……都是 https://服务器/#…）。
   * 只认 https，只留下 # 后面的部分，所以只会打开那台服务器的首页。
   */
  function linkTarget(raw) {
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:" || u.username || u.password) return null;
      return { origin: u.origin, href: u.origin + "/" + u.hash.slice(0, 2000) };
    } catch {
      return null;
    }
  }

  /** 链接来自另一台服务器（或者还没填过地址）：先问，同意了才换。 */
  function askSwitch(link, saved) {
    setup.hidden = true;
    opening.hidden = true;
    const box = $("switch");
    box.hidden = false;
    $("switchText").textContent = saved ? T.askSwitch(host(link.origin), host(saved)) : T.askNew(host(link.origin));
    const yes = $("switchYes"), no = $("switchNo"), err = $("switchError");
    yes.textContent = T.openLink;
    no.textContent = T.cancel;
    err.hidden = true;
    yes.onclick = async () => {
      yes.disabled = true;
      err.hidden = true;
      try {
        await probe(link.origin);
        await settle(shell.set(link.origin));
        location.replace(link.href);
      } catch (e) {
        err.textContent = T.failed(host(link.origin), e.message);
        err.hidden = false;
      } finally {
        yes.disabled = false;
      }
    };
    no.onclick = () => {
      box.hidden = true;
      if (saved) open(saved);
      else showSetup("");
    };
  }

  let attempt = 0;
  async function open(origin, href) {
    const mine = ++attempt;
    setup.hidden = true;
    $("switch").hidden = true;
    opening.hidden = false;
    retry.hidden = true;
    status.textContent = T.opening(host(origin));
    try {
      await probe(origin);
    } catch (e) {
      if (mine !== attempt) return;
      status.textContent = T.failed(host(origin), e.message);
      retry.hidden = false;
      retry.onclick = () => open(origin);
      return;
    }
    if (mine !== attempt) return; // 等的时候点了「更换服务器」
    location.replace(href || origin + "/");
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
    connect.textContent = T.connecting;
    try {
      await probe(origin);
      await settle(shell.set(origin));
      location.replace(origin + "/");
    } catch (e) {
      showSetup("", e.message);
    } finally {
      connect.disabled = false;
      connect.textContent = T.connect;
    }
  });

  change.addEventListener("click", async () => {
    attempt++;
    showSetup(await shell.get());
    input.focus();
  });

  (async () => {
    const info = await shell.info().catch(() => ({}));
    const saved = info.url || "";
    const link = linkTarget(info.open);
    if (link && link.origin === saved) return open(saved, link.href);
    if (link) return askSwitch(link, saved);
    // ?change：从 Veil 登录页点「更换服务器」回到这里。
    if (saved && !params.has("change")) open(saved);
    else showSetup(saved);
  })();
})();
