/**
 * Persistence for the extension.
 *
 * The Android build used `localStorage`: synchronous, and always present in a
 * WebView. Neither is true in an MV3 extension. `localStorage` does not exist in a
 * service worker, and extension state belongs in `chrome.storage.local` so that
 * every extension page shares one copy that survives a browser restart.
 *
 * `chrome.storage` is asynchronous, but the wallet reads several preferences
 * synchronously while rendering (is there a vault? which server? is the price
 * display on?). Rather than turn every call site into an async state machine, this
 * module keeps an in-memory mirror with the same synchronous shape as localStorage:
 *
 *   • `hydrate()` fills the mirror once, before React mounts;
 *   • `getItem` / `setItem` / `removeItem` behave like their localStorage namesakes;
 *   • writes go through to chrome.storage, and `onChanged` keeps the mirror honest
 *     if another extension page writes at the same time.
 *
 * Outside an extension (`npm run dev`, and the Node test harness) there is no
 * chrome API, so an in-memory store is used instead. Nothing persists there, which
 * is exactly what tests want.
 */

interface StorageArea {
  get(keys: null | string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
}

const mirror = new Map<string, string>();

let area: StorageArea | null = null;
let hydration: Promise<void> | null = null;

/** Wrap `chrome.storage.local`, or return null when it is not there. */
function detectArea(): StorageArea | null {
  const api = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local;
  if (!api) return null;
  return {
    get: (keys) => api.get(keys) as Promise<Record<string, unknown>>,
    set: (items) => api.set(items) as Promise<void>,
    remove: (key) => api.remove(key) as Promise<void>,
    clear: () => api.clear() as Promise<void>,
  };
}

function applyChanges(changes: Record<string, { newValue?: unknown }>): void {
  for (const [key, change] of Object.entries(changes)) {
    if (typeof change.newValue === "string") mirror.set(key, change.newValue);
    else mirror.delete(key);
  }
}

/**
 * Load persisted values into the mirror. Must be awaited before the first render:
 * otherwise a returning user is shown the onboarding screen for a frame and could
 * try to create a second wallet on top of an existing vault.
 */
export function hydrate(): Promise<void> {
  if (hydration) return hydration;
  hydration = (async () => {
    area = detectArea();
    if (!area) return;
    const stored = await area.get(null);
    for (const [key, value] of Object.entries(stored)) {
      if (typeof value === "string") mirror.set(key, value);
    }
    (globalThis as { chrome?: typeof chrome }).chrome?.storage?.onChanged?.addListener(
      (changes, areaName) => {
        if (areaName === "local") applyChanges(changes);
      },
    );
  })();
  return hydration;
}

export function getItem(key: string): string | null {
  const value = mirror.get(key);
  return value === undefined ? null : value;
}

export function setItem(key: string, value: string): void {
  mirror.set(key, value);
  // Fire-and-forget: a quota failure must not break signing or rendering. The
  // mirror keeps this session working even if persistence fails.
  void area?.set({ [key]: value }).catch((err: unknown) => {
    console.error(`could not persist ${key}`, err);
  });
}

export function removeItem(key: string): void {
  mirror.delete(key);
  void area?.remove(key).catch((err: unknown) => {
    console.error(`could not remove ${key}`, err);
  });
}

/**
 * Like `setItem`, but resolves only once chrome.storage has taken the write, and
 * rejects when it could not. For the few values that must not be lost if the
 * popup closes the next moment (see paymentRecordStore.ts).
 */
export async function setItemDurably(key: string, value: string): Promise<void> {
  const before = mirror.get(key);
  mirror.set(key, value);
  try {
    await area?.set({ [key]: value });
  } catch (e) {
    // Chrome does not have it, so this popup must not go on as if it did.
    if (mirror.get(key) === value) {
      if (before === undefined) mirror.delete(key);
      else mirror.set(key, before);
    }
    throw e;
  }
}

/** Like `removeItem`, resolving once chrome.storage has removed the key. */
export async function removeItemDurably(key: string): Promise<void> {
  mirror.delete(key);
  await area?.remove(key);
}

/** Remove everything this extension stored. Used when the wallet is deleted. */
export async function clearAll(): Promise<void> {
  mirror.clear();
  await area?.clear();
}

/**
 * Keys currently held in the mirror that start with `prefix`.
 *
 * Used by bounded caches (see glyphs.ts) to evict their own entries when space
 * runs out — the mirror is the synchronous source of truth, so enumerating it
 * needs no async chrome.storage call.
 */
export function keysWithPrefix(prefix: string): string[] {
  const out: string[] = [];
  for (const key of mirror.keys()) {
    if (key.startsWith(prefix)) out.push(key);
  }
  return out;
}

/** Test hook: drop all state so a fresh scenario starts clean. */
export function __resetForTests(): void {
  mirror.clear();
  area = null;
  hydration = null;
}

/** The size of what the keys starting with `prefix` hold, in characters. */
export function sizeWithPrefix(prefix: string): number {
  let size = 0;
  for (const [key, value] of mirror) {
    if (key.startsWith(prefix)) size += key.length + value.length;
  }
  return size;
}

/** True when running inside a real extension (as opposed to tests or `npm run dev`). */
export function hasChromeStorage(): boolean {
  return area !== null;
}
