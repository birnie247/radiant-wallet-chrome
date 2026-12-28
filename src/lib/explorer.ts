/**
 * Block explorer links for a transaction.
 *
 * `rxdexplorer.com` is the default, and links use its `/tx/<txid>` path.
 * `radiantexplorer.com` was the default before and stays on the allowlist
 * below.
 *
 * The host here must be in `ALLOWED_EXPLORER_HOSTS`, or openTab.ts refuses to
 * open the link.
 */
export const EXPLORER_TX_BASE = "https://rxdexplorer.com/tx/";

/** Radiant transaction ids are 64 hex characters. */
export function isTxid(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value.trim());
}

/**
 * Explorer URL for a transaction, or null when the txid is not well formed.
 *
 * Returning null rather than a malformed link matters because the URL is handed
 * to the browser: openTab.ts only accepts https on an allowlisted host, and
 * this keeps a bad value from ever reaching it.
 */
export function explorerTxUrl(txid: string): string | null {
  const value = txid.trim().toLowerCase();
  return isTxid(value) ? `${EXPLORER_TX_BASE}${value}` : null;
}

/**
 * Hosts the wallet is willing to open.
 *
 * The Android build enforces this in its native plugin. Here it is in the JS
 * layer: `chrome.tabs.create` will navigate anywhere, so the allowlist is what
 * keeps the wallet from becoming a generic URL launcher if a bad value ever
 * reaches a link.
 */
export const ALLOWED_EXPLORER_HOSTS: readonly string[] = [
  // The default explorer (EXPLORER_TX_BASE above).
  "rxdexplorer.com",
  "www.rxdexplorer.com",
  "radiantexplorer.com",
  "www.radiantexplorer.com",
];

/** True only for https URLs on an allowlisted explorer host. */
export function isAllowedExplorerUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    ALLOWED_EXPLORER_HOSTS.includes(parsed.hostname.toLowerCase())
  );
}
