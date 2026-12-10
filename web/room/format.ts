// Times and dates as the chat shows them, in the interface language.
import { $t, locale } from "../i18n/index.js";

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const hm = { hour: "2-digit", minute: "2-digit" } as const;

/** When a disappearing message goes: a time today, a date and time otherwise. */
export function until(ts: number): string {
  const d = new Date(ts);
  return sameDay(new Date(), d) ? d.toLocaleTimeString(locale(), hm) : d.toLocaleString(locale(), { month: "numeric", day: "numeric", ...hm });
}

/** A message's time in a tooltip or a thread chip ("" if it has none). */
export const time = (ts: number): string => (ts ? until(ts) : "");

/** Inside a bubble only the clock time: the date is on the day line. */
export const clock = (ts: number): string => (ts ? new Date(ts).toLocaleTimeString(locale(), { ...hm, hour12: false }) : "");

/** The date line above the first message of each day: "" when `prev` was the same day. */
export function dayLabel(ts: number, prev: number | undefined): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (prev && sameDay(new Date(prev), d)) return "";
  const now = new Date();
  if (sameDay(now, d)) return $t("今天");
  if (sameDay(new Date(now.getTime() - 86400_000), d)) return $t("昨天");
  return d.toLocaleDateString(locale(), now.getFullYear() === d.getFullYear() ? { month: "long", day: "numeric", weekday: "short" } : { year: "numeric", month: "long", day: "numeric" });
}
