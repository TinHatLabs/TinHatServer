// mediaCache.ts — the object-URL LRU behind media.ts (reference-counted, revoked only when evicted AND unreferenced)
// and the picture-fetch retry rule (tile-avatars, persona.ts). Pure: no app imports, so node tests run it as is.
import { classifyFailure, retryDelaySeconds, type FailKind } from "./persona";

// ---- object-URL LRU --------------------------------------------------------------------------

interface Entry {
  /** review r1: explicit, so only an expired FAILED entry is replaced (a pending retry is shared by every caller) */
  state: "pending" | "ready" | "failed";
  url?: string;
  bytes: number;
  refs: number;
  lastUsed: number;
  promise: Promise<string>;
  /** dropped from the cache (logout, or replaced): its URL is revoked on its last release */
  retired?: boolean;
}

/** tile-avatars: a failed fetch is never remembered as "no picture": its key is tried again after the persona retry
 *  delay (2, 4, … 60 s transient; 600 s permanent), counting its failures. "No session yet" (status -2) is not
 *  remembered at all: the hooks fetch again when a client is published. */
interface Failure {
  at: number;
  attempts: number;
  kind: FailKind;
}
const failures = new Map<string, Failure>();
/** ms until `key` may be fetched again (0 = now). */
export function retryInMs(key: string, now = Date.now()): number {
  const f = failures.get(key);
  if (!f) return 0;
  return Math.max(0, f.at + retryDelaySeconds(f.kind, f.attempts) * 1000 - now);
}
export const statusOf = (e: unknown) => {
  const st = (e as { status?: unknown })?.status;
  return typeof st === "number" ? st : 0;
};

const MAX_ENTRIES = 400;
const MAX_BYTES = 192 * 1024 * 1024;
const lru = new Map<string, Entry>();
let totalBytes = 0;

/** Failure records past twice the longest retry delay belong to pictures nobody asks for any more (review r1). */
const FAILURE_KEEP_MS = 2 * retryDelaySeconds("permanent", 1) * 1000;
function pruneFailures(now = Date.now()) {
  if (failures.size <= MAX_ENTRIES) return;
  for (const [k, f] of failures) if (now - f.at > FAILURE_KEEP_MS && !(lru.get(k)?.refs ?? 0)) failures.delete(k);
}

function evict() {
  pruneFailures();
  if (lru.size <= MAX_ENTRIES && totalBytes <= MAX_BYTES) return;
  // unreferenced loaded pictures AND unreferenced failures (review r1: failed entries were never evicted)
  const victims = [...lru.entries()].filter(([, e]) => e.refs === 0 && e.state !== "pending").sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  for (const [k, e] of victims) {
    if (lru.size <= MAX_ENTRIES && totalBytes <= MAX_BYTES) break;
    if (e.url) {
      URL.revokeObjectURL(e.url);
      totalBytes -= e.bytes;
    }
    lru.delete(k);
  }
}

/** Bumped by clearMediaCache: a load that finishes after it belongs to no cache (review r1). */
let generation = 0;

/** Drop every cached object URL (logout). One still on screen is revoked when it is released (review r1: it leaked). */
export function clearMediaCache(): void {
  generation++;
  for (const e of lru.values()) {
    if (e.url && e.refs === 0) URL.revokeObjectURL(e.url);
    else e.retired = true;
  }
  lru.clear();
  failures.clear();
  totalBytes = 0;
}

/** Imperative, any loader: a referenced object URL for `key` (the cache + the retry rule above; release() when done). */
export function acquireKeyed(key: string, load: () => Promise<Blob>): { promise: Promise<string>; release: () => void } {
  return acquire(key, load);
}

export function acquire(key: string, load: () => Promise<Blob>): { promise: Promise<string>; release: () => void } {
  let e = lru.get(key);
  // a failed key is kept (its rejected promise answers) only until its retry time; a pending one is shared
  if (e && e.state === "failed" && retryInMs(key) === 0) {
    lru.delete(key);
    e = undefined;
  }
  // review r2: a failed entry evicted while it was still waiting is not loaded again early: a stand-in failed entry
  // answers until the retry time (no load, no extra failure counted)
  if (!e && retryInMs(key) > 0) {
    const waiting: Entry = { state: "failed", bytes: 0, refs: 0, lastUsed: Date.now(), promise: Promise.reject(Object.assign(new Error("waiting to retry"), { status: 0 })) };
    waiting.promise.catch(() => undefined);
    lru.set(key, waiting);
    e = waiting;
  }
  if (!e) {
    const gen = generation;
    const entry: Entry = { state: "pending", bytes: 0, refs: 0, lastUsed: Date.now(), promise: Promise.resolve("") };
    const current = () => gen === generation && lru.get(key) === entry;
    entry.promise = load().then(
      (blob) => {
        entry.url = URL.createObjectURL(blob);
        entry.state = "ready";
        if (!current()) {
          // cleared or replaced meanwhile: only the callers holding it see it, and it goes with their last release
          entry.retired = true;
          if (entry.refs === 0) {
            URL.revokeObjectURL(entry.url);
            entry.url = undefined;
          }
          return entry.url ?? "";
        }
        failures.delete(key);
        entry.bytes = blob.size;
        totalBytes += blob.size;
        evict();
        return entry.url;
      },
      (err: unknown) => {
        entry.state = "failed";
        if (!current()) throw err;
        const st = statusOf(err);
        if (st === -2) {
          lru.delete(key);
        } else {
          const prev = failures.get(key);
          failures.set(key, { at: Date.now(), attempts: (prev?.attempts ?? 0) + 1, kind: classifyFailure(st) });
        }
        throw err;
      },
    );
    entry.promise.catch(() => undefined);
    lru.set(key, entry);
    e = entry;
  }
  const entry = e;
  entry.refs++;
  entry.lastUsed = Date.now();
  let released = false;
  return {
    promise: entry.promise,
    release: () => {
      if (released) return;
      released = true;
      entry.refs = Math.max(0, entry.refs - 1);
      entry.lastUsed = Date.now();
      if (entry.retired) {
        if (entry.refs === 0 && entry.url) {
          URL.revokeObjectURL(entry.url);
          entry.url = undefined;
        }
        return;
      }
      evict();
    },
  };
}


/** The object URL cached for `key`, if it is loaded. */
export function cachedUrl(key: string): string | undefined {
  return lru.get(key)?.url;
}
