/**
 * Where the payment record is kept (see unsettled.ts): the extension's storage,
 * `chrome.storage.local`. A change is handed to Chrome before its call resolves,
 * so a popup closed right after the broadcast has not lost it. The Android build
 * keeps the record in a native store for the same reason.
 */
import {
  getItem,
  keysWithPrefix,
  removeItemDurably,
  setItemDurably,
} from "./storage";

/** Every key kept here starts with this. */
export const RECORD_PREFIX = "rxd.wallet.unsettled.";

/** Each call rejects when the storage cannot be used. */
interface PaymentRecordStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  /** Remove the entry only if it still is `value`. */
  removeIf(key: string, value: string): Promise<void>;
  clear(): Promise<void>;
}

export const paymentRecordStore: PaymentRecordStore = {
  get: async (key) => getItem(key),
  set: (key, value) => setItemDurably(key, value),
  removeIf: async (key, value) => {
    if (getItem(key) === value) await removeItemDurably(key);
  },
  clear: async () => {
    await Promise.all(keysWithPrefix(RECORD_PREFIX).map(removeItemDurably));
  },
};
