// Local persistence for MLS group state, key packages and message history.
//
// Everything goes through a tiny key-value interface so the same client code
// runs in browsers (IndexedDB) and in Node tests (memory).
//
// In the browser every value is encrypted with AES-256-GCM under a
// non-extractable key kept in the same IndexedDB. That does not stop code
// running in the page, but it keeps plaintext history and private keys out
// of the raw files on disk (backups, disk images, other programs reading the
// browser profile).

export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  /** All entries whose key starts with `prefix`, in key order. */
  list<T>(prefix: string): Promise<[string, T][]>;
  /** Just the keys that start with `prefix`, in key order: nothing is read or decrypted. */
  keys(prefix: string): Promise<string[]>;
  /** The entries with keys from `from` to `to` (both included), in key order. */
  range<T>(from: string, to: string): Promise<[string, T][]>;
}

export class MemoryStore implements Store {
  private m = new Map<string, string>();
  async get<T>(key: string) {
    const v = this.m.get(key);
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }
  async put(key: string, value: unknown) {
    this.m.set(key, JSON.stringify(value));
  }
  async del(key: string) {
    this.m.delete(key);
  }
  async list<T>(prefix: string) {
    return [...this.m.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((k) => [k, JSON.parse(this.m.get(k)!) as T] as [string, T]);
  }
  async keys(prefix: string) {
    return [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async range<T>(from: string, to: string) {
    return [...this.m.keys()]
      .filter((k) => k >= from && k <= to)
      .sort()
      .map((k) => [k, JSON.parse(this.m.get(k)!) as T] as [string, T]);
  }
}

// ---- IndexedDB ---------------------------------------------------------------

const DB_NAME = "veil";
const DB_VERSION = 2;

export function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("identity")) db.createObjectStore("identity");
      if (!db.objectStoreNames.contains("data")) db.createObjectStore("data");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let dbPromise: Promise<IDBDatabase> | undefined;
const db = () => (dbPromise ??= openDb().then((d) => {
  d.onversionchange = () => (d.close(), (dbPromise = undefined));
  return d;
}));

export function idbRequest<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const req = fn(d.transaction(store, mode).objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

type Sealed = { iv: Uint8Array; ct: ArrayBuffer };
const te = new TextEncoder();
const td = new TextDecoder();

/** Per-user, encrypted view of the "data" object store. Keys are prefixed with the user name. */
export class IdbStore implements Store {
  private constructor(private prefix: string, private key: CryptoKey) {}

  static async open(user: string): Promise<IdbStore> {
    const slot = `${user}#storage`;
    let key = await idbRequest<CryptoKey | undefined>("identity", "readonly", (s) => s.get(slot));
    if (!key) {
      key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      await idbRequest("identity", "readwrite", (s) => s.put(key, slot));
    }
    return new IdbStore(`${user}/`, key);
  }

  private async seal(v: unknown): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { iv, ct: await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.key, te.encode(JSON.stringify(v))) };
  }

  private async open<T>(s: Sealed): Promise<T> {
    return JSON.parse(td.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: s.iv as BufferSource }, this.key, s.ct))) as T;
  }

  async get<T>(key: string) {
    const s = await idbRequest<Sealed | undefined>("data", "readonly", (st) => st.get(this.prefix + key));
    return s ? this.open<T>(s) : undefined;
  }

  async put(key: string, value: unknown) {
    const sealed = await this.seal(value);
    await idbRequest("data", "readwrite", (st) => st.put(sealed, this.prefix + key));
  }

  async del(key: string) {
    await idbRequest("data", "readwrite", (st) => st.delete(this.prefix + key));
  }

  async list<T>(prefix: string) {
    return this.read<T>(IDBKeyRange.bound(this.prefix + prefix, this.prefix + prefix + "￿"));
  }

  async keys(prefix: string) {
    const range = IDBKeyRange.bound(this.prefix + prefix, this.prefix + prefix + "￿");
    const keys = await idbRequest<IDBValidKey[]>("data", "readonly", (st) => st.getAllKeys(range));
    return keys.map((k) => (k as string).slice(this.prefix.length));
  }

  async range<T>(from: string, to: string) {
    return this.read<T>(IDBKeyRange.bound(this.prefix + from, this.prefix + to));
  }

  private async read<T>(range: IDBKeyRange) {
    const [keys, vals] = await Promise.all([
      idbRequest<IDBValidKey[]>("data", "readonly", (st) => st.getAllKeys(range)),
      idbRequest<Sealed[]>("data", "readonly", (st) => st.getAll(range)),
    ]);
    // All at once: one by one, a few hundred saved messages took a noticeable
    // part of a second on a slow phone (scripts/startup-bench.ts).
    const opened = await Promise.all(vals.map((v) => this.open<T>(v)));
    return keys.map((k, i) => [(k as string).slice(this.prefix.length), opened[i]] as [string, T]);
  }
}
