// Plain calls to the server's JSON API (/api/...) with the session cookie,
// for the admin pages and other screens that need no app state. Calls that
// change app state (ui, rooms) stay in session.ts and use callApi from here.

/** Call /api<path>; the server's `error` becomes the thrown message. */
export async function callApi<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

// ---- registration invites (src/server/invites.ts) ----------------------------------

export interface RegInvite {
  id: string;
  createdAt: number;
  expiresAt: number;
  usedBy: string | null;
  usedAt: number | null;
}

export const listRegInvites = () => callApi<{ invites: RegInvite[]; mode: "invite" | "open" }>("GET", "/invites");

/** A new single-use registration link (the code is only in the link; the server keeps its hash). */
export async function createRegInvite(): Promise<{ id: string; url: string; expiresAt: number }> {
  const r = await callApi<{ id: string; code: string; expiresAt: number }>("POST", "/invites");
  return { id: r.id, url: `${location.origin}/#join=${r.code}`, expiresAt: r.expiresAt };
}

export const revokeRegInvite = (id: string) => callApi("DELETE", `/invites/${encodeURIComponent(id)}`);

// ---- admin (src/server/admin.ts) ---------------------------------------------------

export interface AdminUser {
  name: string;
  createdAt: number;
  admin: boolean;
  ai: boolean;
  /** Set while suspended (src/server/moderation.ts). */
  suspendedAt: number | null;
  /** Open reports that name this account. */
  reports: number;
  /** Where single sign-on is on: linked to an account at the identity provider (src/server/sso.ts). */
  sso?: boolean;
  /** The identity provider stopped vouching for the account: signed out everywhere since then (src/server/ssoRecheck.ts). */
  ssoLockedAt?: number | null;
  /** Suspended because it stayed locked too long, not by an admin: a sign-in at the provider lifts it. */
  ssoRemoved?: boolean;
  /** The provider gave no refresh token, so the account cannot be checked there. */
  ssoUnchecked?: boolean;
}

/** A report to the admins (src/server/moderation.ts). `messages` is what the reporter chose to attach. */
export interface AdminReport {
  id: string;
  reporter: string;
  reported: string;
  reason: "spam" | "harassment" | "illegal" | "other";
  note: string | null;
  messages: { text: string; at: number }[];
  createdAt: number;
  handledAt: number | null;
  outcome: "dismissed" | "suspended" | null;
  /** The reported account is suspended now. */
  suspended: boolean;
}

const adminApi = <T>(method: string, path: string, body?: unknown) => callApi<T>(method, `/admin${path}`, body);

export const adminUsers = (q = "") => adminApi<{ total: number; users: AdminUser[] }>("GET", `/users?q=${encodeURIComponent(q)}`);
export const setUserAi = (name: string, ai: boolean) => adminApi("PUT", `/users/${encodeURIComponent(name)}`, { ai });
export const setUserSuspended = (name: string, suspended: boolean) => adminApi("PUT", `/users/${encodeURIComponent(name)}`, { suspended });
/** Unlink an account from the identity provider: its sessions end, and it is an ordinary account again. */
export const unlinkUserSso = (name: string) => adminApi("PUT", `/users/${encodeURIComponent(name)}`, { sso: false });
export const adminReports = (handled = false) => adminApi<{ open: number; reports: AdminReport[] }>("GET", `/reports${handled ? "?handled=1" : ""}`);
export const dismissReport = (id: string) => adminApi("PUT", `/reports/${encodeURIComponent(id)}`, { outcome: "dismissed" });

/** Backups and alerts (src/server/ops.ts). Counts only. */
export interface OpsBackup {
  at: number;
  ok: boolean;
  key?: string;
  bytes?: number;
  rows?: number;
  error?: string;
}
export interface OpsStatus {
  checkedAt: number;
  errors: { last30m: number; last24h: number; threshold: number };
  ai: { last24h: number; threshold: number; offered: boolean };
  backup: { enabled: boolean; keepDays: number; last: OpsBackup | null };
  backups: { key: string; bytes: number; at: number }[];
  backupCount: number;
  webhook: boolean;
  warnings: { kind: string; text: string }[];
}
export const opsStatus = () => adminApi<OpsStatus>("GET", "/status");
export const opsBackupNow = () => adminApi<OpsBackup>("POST", "/backup");
export const opsAlertTest = () => adminApi("POST", "/alert-test");
