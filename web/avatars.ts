// Decrypted avatars, as object URLs, for the page's lifetime. The ciphertext
// itself is cached by the browser (it never changes for an id), so after a
// reload only the decryption is redone.
import { reactive } from "vue";
import type { AvatarRef } from "../src/shared/avatar.js";

type Fetcher = (ref: AvatarRef) => Promise<{ bytes: Uint8Array; mime: string }>;

/** id -> object URL; "" while loading or when it could not be opened. */
const urls = reactive(new Map<string, string>());
const failedAt = new Map<string, number>();
let fetcher: Fetcher | undefined;
const RETRY_MS = 60_000;

export function setAvatarFetcher(f: Fetcher | undefined) {
  fetcher = f;
}

const toUrl = (bytes: Uint8Array, mime: string) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));

/** The picture for an avatar, or "" until it is there (reactive: the template re-renders when it arrives). */
export function avatarUrl(ref: AvatarRef | null | undefined): string {
  if (!ref) return "";
  const have = urls.get(ref.id);
  if (have) return have;
  const failed = failedAt.get(ref.id);
  if (have === "" && (!failed || Date.now() - failed < RETRY_MS)) return "";
  if (!fetcher) return "";
  urls.set(ref.id, "");
  failedAt.delete(ref.id);
  fetcher(ref).then(
    ({ bytes, mime }) => urls.set(ref.id, toUrl(bytes, mime)),
    (e) => {
      // Gone (replaced by a newer one we have not heard of yet) or unreadable: the generated avatar shows.
      failedAt.set(ref.id, Date.now());
      console.warn("avatar", ref.id, e);
    },
  );
  return "";
}

/** A picture we just uploaded ourselves: no need to fetch it back. */
export function rememberAvatar(ref: AvatarRef, bytes: Uint8Array, mime: string) {
  if (!urls.get(ref.id)) urls.set(ref.id, toUrl(bytes, mime));
}
