// What the Worker is given: bindings (wrangler.jsonc) and settings (the
// VEIL_* repository variables, written without the prefix by scripts/deploy.mjs).
// Each module declares the part it needs (AiEnv, OpsEnv, ...); this is all of it.
import type { AiEnv } from "./ai.js";
import type { AndroidEnv } from "./android.js";
import type { Room } from "./room.js";
import type { Sync } from "./sync.js";

export interface Env extends Pick<AiEnv, "AI" | "WORKERS_AI" | "AI_MODEL" | "AI_PER_HOUR" | "AI_PER_DAY" | "AI_FAKE" | "ADMINS" | "AI_NEW_USERS">, AndroidEnv {
  ROOM: DurableObjectNamespace<Room>;
  /** One per user: tells their devices what changed (sync.ts). */
  SYNC: DurableObjectNamespace<Sync>;
  DB: D1Database;
  /** The web app's files (wrangler.jsonc assets.binding): / and /about are served through page.ts. */
  ASSETS?: Fetcher;
  /** "1" turns on /debug routes. Set only by `npm run dev`, never in production. */
  VEIL_DEBUG?: string;
  RP_ID?: string;
  ORIGIN?: string;
  AUTH_RATE_LIMIT?: string;
  /** Encrypted attachments (see files.ts). */
  FILES: R2Bucket;
  FILE_MAX_MB?: string;
  FILE_QUOTA_MB?: string;
  /** "on": a public demo: a notice on the page, everything wiped daily, no admin, small attachments (demo.ts). */
  DEMO?: string;
  /** Days to keep message ciphertext and attachments. Default 30; "0" keeps them forever. */
  RETENTION_DAYS?: string;
  /** "invite": only with an invite. Default: anyone may register (registration.ts). */
  REGISTRATION?: string;
  /** Add policy of new accounts (consent.ts): "anyone", or (default) "ask". */
  ADD_POLICY?: string;
  /** Backups and alerts (backup.ts, ops.ts). */
  BACKUP?: string;
  BACKUP_KEEP_DAYS?: string;
  ALERT_WEBHOOK?: string;
  ALERT_ERRORS?: string;
  ALERT_AI_PER_DAY?: string;
  SITE_NAME?: string;
  /** Storage caps per room and per room owner per day, MB (room.ts). */
  ROOM_MAX_MB?: string;
  OWNER_DAY_MB?: string;
  /** "off": new groups keep the original suite and old groups are not upgraded to post-quantum (docs/pq.md). Default on. */
  PQ?: string;
  /** Single sign-on with an OpenID Connect identity provider (ssoConfig.ts, docs/sso.md). SSO_ISSUER turns it on. */
  SSO_ISSUER?: string;
  SSO_CLIENT_ID?: string;
  SSO_CLIENT_SECRET?: string;
  SSO_MODE?: string;
  SSO_NAME?: string;
  SSO_REQUIRE?: string;
  SSO_RECHECK_HOURS?: string;
  SSO_REMOVE_DAYS?: string;
  /** Push relay for the Android app (push.ts): a URL, or "off". Default: the official app's relay. */
  PUSH_RELAY?: string;
}
