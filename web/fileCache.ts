// Decrypted attachments, as object URLs, kept for the page's lifetime so
// scrolling back is instant. A disappearing message takes its attachment
// out of here too (forgetFile), so the plaintext does not outlive it.
const cache = new Map<string, Promise<string>>();

export function cachedFile(id: string, load: () => Promise<string>): Promise<string> {
  let p = cache.get(id);
  if (!p) {
    p = load();
    cache.set(id, p);
    p.catch(() => cache.delete(id));
  }
  return p;
}

export function forgetFile(id: string) {
  const p = cache.get(id);
  if (!p) return;
  cache.delete(id);
  p.then((url) => URL.revokeObjectURL(url)).catch(() => {});
}
