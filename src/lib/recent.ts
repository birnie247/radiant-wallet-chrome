import type { HistoryEntry } from "./history";

/**
 * The addresses of the last payments sent, newest first, each once. Read from
 * the history the wallet has loaded; nothing is stored. Only payments proven in
 * a block: any other row is the server's word, and a server could make one up
 * that pays its own address.
 */
export function recentRecipients(history: HistoryEntry[] | null, limit = 5): string[] {
  const paid = (history ?? []).flatMap((entry) => (entry.verified === true && entry.paidTo) || []);
  return [...new Set(paid)].slice(0, limit);
}
