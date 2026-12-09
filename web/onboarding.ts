// First-run guide and the "have you really written down the recovery key"
// state. Both are per account, per browser, and kept in localStorage: they
// are hints for the person in front of this screen, not secrets, and the
// server has no business knowing them.
import { reactive } from "vue";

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
   * ok: the user said they wrote the words down when registering here, or
   *     typed them to recover / unlock.
   * dismissed: the user said not to remind them again.
   * unknown: an account from before this was tracked, or a device added by QR code.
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
