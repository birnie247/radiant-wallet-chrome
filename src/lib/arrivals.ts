import type { HistoryEntry } from "./history";

/** What was seen since the unlock or the last switch. */
export interface Seen {
  ids: ReadonlySet<string>;
  /** The newest block the first load had a payment in; 0 when it had none in a block. */
  floor: number;
}

/**
 * Whether a history just loaded holds an incoming payment not seen before, and
 * what is seen by now. `seen` is null for the first load after an unlock, which
 * only says what was there already. For whole loads only: rows kept from an
 * earlier one say nothing new.
 *
 * The list holds the newest payments only, so an older one can slide into it:
 * a payment in a block no newer than the floor was there already. The floor
 * never rises, so that every payment in a new block counts.
 *
 * A new row that could not be read in full waits for a later load: until then
 * the change of a payment sent can look like a payment received.
 */
export function arrivals(seen: Seen | null, history: HistoryEntry[]): { seen: Seen; arrived: boolean } {
  if (!seen) {
    const floor = Math.max(0, ...history.map((row) => row.height));
    return { seen: { ids: new Set(history.map((row) => row.txid)), floor }, arrived: false };
  }
  const fresh = history.filter((row) => row.bound && !seen.ids.has(row.txid));
  return {
    seen: { ids: new Set([...seen.ids, ...fresh.map((row) => row.txid)]), floor: seen.floor },
    arrived: fresh.some((row) => row.direction === "received" && (row.height <= 0 || row.height > seen.floor)),
  };
}
