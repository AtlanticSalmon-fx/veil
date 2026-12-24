// Shared state of the web app (see ../session.ts): the reactive `ui`
// object the views read, this browser's device, one VeilClient per room,
// and small helpers every part of the session uses. The crypto objects are
// kept out of Vue's reactivity (markRaw); whenever one of them changes we
// bump `ui.tick`, and views read it to re-render.
//
// Only `import type` from src/client/veil.ts and device.ts here and in the
// other session files: the classes come with `await mls()`, so the MLS code
// stays out of the first script (tests/startup.ts checks this).
import { reactive } from "vue";
import type { DeviceLink, DeviceRemoval, LinkCodeView, MyDevice, RoomInfo } from "../../src/client/device.js";
import type { VeilClient, VeilDevice } from "../../src/client/veil.js";
import type { AvatarRef } from "../../src/shared/avatar.js";
import { AI_DEFAULTS, type AiProvider } from "../../src/client/ai.js";
import type { RoomInvite } from "./invites.js";
import type { ChatFlags } from "../../src/shared/chatlist.js";
import { appAuthenticator } from "../appPasskey.js";
import type { Me, SsoInfo } from "../../src/client/account.js";
import { $t } from "../i18n/index.js";

// ssoRegister: back from the identity provider, no account yet. ssoLink: signed in, but the account must be linked first.
export type View = "loading" | "auth" | "phrase" | "unlock" | "link" | "revoked" | "chat" | "ssoRegister" | "ssoLink";

export interface RoomEntry {
  id: string;
  client: VeilClient;
  info?: RoomInfo;
}

// In the Android app, passkeys go through the app (appPasskey.ts).
export const api = { baseUrl: location.origin, authenticator: appAuthenticator };

export const ui = reactive({
  view: "loading" as View,
  /** me.name is the account's ID (random by default, or a chosen username). */
  /** device: the device this session is bound to, as the server said when asked (null straight after signing in). */
  me: null as { name: string; identityKey: string; device?: string | null; admin?: boolean; addPolicy?: "ask" | "anyone"; reports?: number; sso?: Me["sso"] } | null,
  /** People I blocked (session/blocks.ts): their messages are not shown. */
  blocked: [] as string[],
  /** Invitations to groups, waiting for my answer. */
  roomInvites: [] as RoomInvite[],
  /** My display name (only group members see it). Empty = they see my ID. */
  displayName: "",
  /** My avatar (only group members can open it). null = the generated one. */
  avatar: null as AvatarRef | null,
  /** Someone's personal invite link was opened: their ID, until handled. */
  invite: "",
  /** Text to put in a room's message box when it opens (a reply from a notification that was not sent). */
  draft: null as { room: string; text: string } | null,
  /** A group invite link (#g=<code>) was opened or scanned: until joined. `ok` false = no longer valid. */
  groupLink: null as { code: string; name: string; key?: string; ok?: boolean } | null,
  /** Groups I agreed to join (or opened a link to) that nobody has added me to yet. */
  joining: [] as RoomInvite[],
  /** The "scan a QR code" dialog is open. */
  scanning: false,
  /** A registration invite (#join=<code>) was opened: the code, until used. */
  joinCode: "",
  /** What registering here needs (registration.ts on the server). */
  registration: { mode: "open", needInvite: false, turnstile: null, demo: false } as { mode: "open" | "invite"; needInvite: boolean; turnstile: string | null; demo?: boolean; sso?: SsoInfo | null },
  /** The ID of an account just registered (shown with the recovery key). */
  newId: "",
  error: "",
  /** The 24 words, only while the "write this down" screen is up. */
  phrase: [] as string[],
  tick: 0,
  /** The safety-number dialog: who with, and digits from a scanned code (if any). */
  verify: null as { user: string; scanned?: string } | null,
  roomIds: [] as string[],
  activeId: "",
  lastRead: {} as Record<string, string>,
  /** Rooms opened with unread messages: the last-read mark at that moment ("" = nothing read yet). */
  unreadFrom: {} as Record<string, string>,
  /** Group announcements this device has shown: room id -> the announcement's log seq. */
  noticeSeen: {} as Record<string, number>,
  toast: "",
  /** Inside the phone app: the identity provider's page was opened in the phone's browser, this page waits for the link back. */
  ssoWaiting: false,
  /** Read receipts: tell groups what I have read, and see who read mine. This device's setting. */
  receipts: true,
  /** A message to scroll to and flash once its room is open (from search). */
  jump: "",
  /** What I typed in each room and did not send (session/drafts.ts): room id -> text. */
  drafts: {} as Record<string, string>,
  /** Chats I pinned or archived (session/chatlist.ts): room id -> its record. */
  chats: {} as ChatFlags,
  /** Threads: how far I have read each one on this device ("room:root" -> log seq). */
  threadSeen: {} as Record<string, number>,
  /** AI settings shown in the UI. The key itself is never put here. */
  ai: {
    provider: "anthropic" as AiProvider,
    /** OpenAI-compatible endpoint. */
    baseUrl: AI_DEFAULTS.openai.baseUrl,
    /** Anthropic-compatible endpoint; "" = Anthropic's own. */
    anthropicBaseUrl: "",
    model: AI_DEFAULTS.anthropic.model,
    hasKey: false,
    remember: false,
  },
  /** AI answers being generated in this browser, by room id. */
  /** Whether this deployment offers Cloudflare Workers AI (the no-key default). */
  /** available: I may use it; offered: the deployment has it (an admin may turn it on for me). */
  workersAi: { available: false, offered: false, model: "" },
  aiRuns: {} as Record<string, { question: string; text: string; error: string; model: string }>,
  /** My devices (for the devices panel), and new devices waiting for approval. */
  devices: { list: [] as MyDevice[], current: "" as string | null, canApprove: false },
  pendingLinks: [] as (DeviceLink & { code: string; view: LinkCodeView["state"] })[],
  /** One of my devices asked to remove another (an account without passkeys): `mine` asked here, `canConfirm` can say yes here. */
  removals: [] as (DeviceRemoval & { mine: boolean; canConfirm: boolean })[],
  /** My new devices asking this one for chat history. */
  historyRequests: [] as { device: string; label: string; pub: string; pub2?: string; createdAt: number }[],
  /** This device asked my other devices for history and is waiting for it. */
  historyWaiting: false,
  /**
   * This browser, while it is being added as a new device: the safety code
   * it shows, and how far along it is.
   */
  linking: {
    code: "",
    // waiting: no code yet; compare: code shown, the person checks it on
    // both screens; confirmed: they said it matches here, waiting for the
    // other device; mismatch: they said it does not.
    status: "" as "" | "claiming" | "waiting" | "compare" | "confirmed" | "approved" | "passkey" | "denied" | "expired" | "error" | "mismatch",
    user: "",
  },
});

/** What this deployment calls its identity provider's accounts (the deployer's wording, or "work account"). */
export const ssoName = () => ui.registration.sso?.name || $t("单位账号");

/** This browser's device, once signed in (set by ../session.ts). */
export let device: VeilDevice | undefined;
export const setDevice = (d: VeilDevice) => (device = d);
export const rooms = new Map<string, RoomEntry>();

/** What the page leaves on window for the browser tests (tests/*.ts) to read. */
export type TestHooks = { veilReady?: string; veilLastError?: string; veilError?: string; veilApp?: object };
export const w = window as Window & TestHooks;
export const setReady = (v: string) => (w.veilReady = v);

export const bump = () => ui.tick++;

// The MLS code (ts-mls and the client built on it) is most of the app's
// size and only needed once signed in: it is fetched then, or while the
// sign-in page is up, so that page comes up sooner on a slow phone.
let mlsLoad: Promise<typeof import("../../src/client/veil.js")> | undefined;
export const mls = () => (mlsLoad ??= import("../../src/client/veil.js"));
/** Fetch the signed-in part of the app: right away, or once the page is idle. */
export function preloadChat(now = false) {
  const go = () => {
    mls().catch(() => (mlsLoad = undefined));
    import("../components/ChatScreen.vue").catch(() => {});
  };
  if (now) go();
  else if ("requestIdleCallback" in window) requestIdleCallback(go, { timeout: 3000 });
  else setTimeout(go, 500);
}

export function showError(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  ui.error = msg;
  w.veilLastError = msg;
}

export function toast(msg: string) {
  ui.toast = msg;
  setTimeout(() => ui.toast === msg && (ui.toast = ""), 4000);
}

/** Run an action from a button: clear the old error, show a new one. */
export function guard<A extends unknown[]>(fn: (...a: A) => Promise<unknown>) {
  return (...a: A) => {
    ui.error = "";
    return fn(...a).catch(showError);
  };
}

export const room = (id: string) => rooms.get(id);
export const activeRoom = () => (ui.activeId ? rooms.get(ui.activeId) : undefined);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Who was signed in on this browser last time (only to draw the chat before the server answers). */
export const LAST_USER = "veil:lastUser";
