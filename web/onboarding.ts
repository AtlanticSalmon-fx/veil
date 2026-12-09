// First-run guide and the "have you really written down the recovery key"
// state. Both are per account, per browser, and kept in localStorage: they
// are hints for the person in front of this screen, not secrets, and the
// server has no business knowing them.
import { reactive } from "vue";
import { identityFromPhrase } from "../src/shared/recovery.js";

const key = (what: "guide" | "backup", user: string) => `veil:${what}:${user}`;
const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null; // storage blocked: behave as "not yet"
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage blocked: the hint simply shows again next time */
  }
};

export const onboarding = reactive({
  user: "",
  /** The first-run guide was finished or skipped on this browser. */
  guideDone: true,
  /**
   * ok: the words were checked against what the user wrote down (the quiz
   *     after registering, or typing all 24 here later, or recovering with them).
   * dismissed: the user said not to remind them again.
   * unknown: an account from before the quiz existed, or a device added by QR code.
   */
  backup: "ok" as "ok" | "dismissed" | "unknown",
});

/** Call when the chat opens for `user`. */
export function loadOnboarding(user: string) {
  onboarding.user = user;
  onboarding.guideDone = read(key("guide", user)) === "done";
  const b = read(key("backup", user));
  onboarding.backup = b === "ok" || b === "dismissed" ? b : "unknown";
}

export function finishGuide() {
  onboarding.guideDone = true;
  if (onboarding.user) write(key("guide", onboarding.user), "done");
}

/** The user proved they have the words (works before the chat is open, too). */
export function markBackedUp(user: string) {
  if (!user) return;
  write(key("backup", user), "ok");
  if (onboarding.user === user) onboarding.backup = "ok";
}

export function dismissBackupReminder() {
  onboarding.backup = "dismissed";
  if (onboarding.user) write(key("backup", onboarding.user), "dismissed");
}

/**
 * Check the 24 words the user typed from paper against this account's
 * identity key. Everything happens in this browser; nothing is sent or kept.
 */
export async function checkBackup(phrase: string, identityKey: string): Promise<void> {
  let expected = identityKey;
  if (!expected) {
    const res = await fetch("/api/auth/me", { credentials: "same-origin" });
    expected = ((await res.json()) as { user: { identityKey: string } | null }).user?.identityKey ?? "";
  }
  const id = await identityFromPhrase(phrase);
  if (!expected || id.publicKey !== expected) throw new Error("这 24 个词不是这个账号的恢复密钥：请对照纸上再检查一遍，或者你抄的是别的账号的");
  markBackedUp(onboarding.user);
}

/** Which of the 24 words to ask for: `n` different positions, in order. */
export function pickQuiz(total: number, n = 3): number[] {
  const picked = new Set<number>();
  const buf = new Uint32Array(1);
  while (picked.size < Math.min(n, total)) {
    crypto.getRandomValues(buf);
    picked.add(buf[0] % total);
  }
  return [...picked].sort((a, b) => a - b);
}
