/**
 * Live balance updates via ElectrumX push subscriptions.
 *
 * Rather than polling, we subscribe to the scripthashes we care about: the
 * server sends a notification the moment the output set for an address changes,
 * which is what makes a received payment appear within a second or two of the
 * mempool/block update, with no extra traffic while nothing happens.
 *
 * The wallet's addresses are already revealed to the server by the gap-limit
 * scan, so subscribing adds no new exposure in kind.
 *
 * Two guards matter here:
 *
 *   • SETTLE WINDOW — a fresh subscription must not immediately trigger a
 *     re-scan. Some servers answer the subscribe request with the current status
 *     as a notification; treating that as news would put the app in a
 *     scan→resubscribe→scan loop. Notifications in the first second are ignored,
 *     and nothing is lost because the scan that established the subscription had
 *     just read the same state.
 *   • DEBOUNCE — one incoming transaction usually touches several of our
 *     addresses (payment + change), and a burst of notifications must produce
 *     one re-scan, not one per address.
 *
 * A single address failing to subscribe never breaks the others: a server may
 * cap subscriptions, and the rest still work.
 */
import { addressToScriptHash, type ElectrumClient } from "@radiant-core/sdk";
import type { ScannedAddress } from "./wallet";
import { tokenScriptHashesFor } from "./glyphs";

/** Structural subset of ElectrumClient — lets tests pass a fake. */
export interface AddressWatcher {
  subscribe(
    addressOrScriptHash: string,
    onUpdate: (status: string | null) => void,
  ): Promise<string | null>;
  unsubscribe(addressOrScriptHash: string): Promise<unknown>;
}

export interface WatchOptions {
  /** Also watch this many unused addresses, to catch the next payment. */
  lookahead?: number;
  /** Coalesce a burst of notifications into one callback. */
  debounceMs?: number;
  /** Ignore notifications this soon after subscribing (see SETTLE WINDOW). */
  settleMs?: number;
  /**
   * Also subscribe to the ZEROED-ref NFT/FT scripthashes under which Glyph
   * token outputs are indexed (see glyphs.ts) so incoming tokens show up in
   * real time. Costs two extra subscriptions per used address; refused
   * subscriptions land in `failed` and the poll still covers us.
   */
  includeTokens?: boolean;
}

export interface WatchHandle {
  /** Addresses the server accepted a subscription for. */
  subscribed: string[];
  /** Addresses the server refused (or that failed mid-way). */
  failed: string[];
  /** Stop receiving updates. Safe to call more than once. */
  dispose: () => Promise<void>;
}

/**
 * Subscriptions on an SDK client, one per script hash. ElectrumClient.subscribe
 * keeps one handler per method name, so each subscription replaced the last and
 * only the newest address ever notified, and its unsubscribe dropped that one
 * handler for every address. This installs one handler for the method and
 * dispatches by script hash.
 */
export function perScripthash(client: ElectrumClient): AddressWatcher {
  const handlers = new Map<string, (status: string | null) => void>();
  // The SDK keeps notification handlers in a private map, keyed by method; it
  // offers no other way to hear more than one script hash.
  const internal = client as unknown as {
    subscriptions: Map<string, (params: unknown[]) => void>;
  };
  internal.subscriptions.set("blockchain.scripthash.subscribe", (params) => {
    const status = params[1];
    handlers.get(String(params[0]))?.(typeof status === "string" ? status : null);
  });
  const hashOf = (addressOrScriptHash: string) =>
    /^[0-9a-fA-F]{64}$/.test(addressOrScriptHash)
      ? addressOrScriptHash.toLowerCase()
      : addressToScriptHash(addressOrScriptHash);
  return {
    async subscribe(addressOrScriptHash, onUpdate) {
      const hash = hashOf(addressOrScriptHash);
      handlers.set(hash, onUpdate);
      return client.request<string | null>("blockchain.scripthash.subscribe", hash);
    },
    async unsubscribe(addressOrScriptHash) {
      const hash = hashOf(addressOrScriptHash);
      handlers.delete(hash);
      return client.request("blockchain.scripthash.unsubscribe", hash);
    },
  };
}

export const DEFAULT_LOOKAHEAD = 3;
export const DEFAULT_DEBOUNCE_MS = 800;
export const DEFAULT_SETTLE_MS = 1_000;

/** Which addresses are worth watching, given a completed scan. */
export function watchTargets(
  addresses: ScannedAddress[],
  lookahead = DEFAULT_LOOKAHEAD,
): string[] {
  const used = addresses.filter((a) => a.used).map((a) => a.key.address);
  // Watch a few addresses past the last used one so the next payment to a fresh
  // address also shows up without a manual refresh.
  const unused = addresses.filter((a) => !a.used).map((a) => a.key.address);
  return [...used, ...unused.slice(0, lookahead)];
}

/**
 * Subscribe to the wallet's addresses.
 * `onChange` is debounced, so callers can re-scan unconditionally.
 */
export async function watchWalletAddresses(
  client: AddressWatcher,
  addresses: ScannedAddress[],
  onChange: () => void,
  options: WatchOptions = {},
): Promise<WatchHandle> {
  const {
    lookahead = DEFAULT_LOOKAHEAD,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    settleMs = DEFAULT_SETTLE_MS,
    includeTokens = false,
  } = options;

  const targets = watchTargets(addresses, lookahead);
  // Tokens are indexed under the zeroed-ref scripthash of each address's
  // NFT/FT scripts — NOT its plain P2PKH hash — so they need their own
  // subscriptions for incoming tokens to appear live (see glyphs.ts). The
  // lookahead addresses too: a token is as likely as a payment to arrive at
  // the next fresh address.
  const tokenTargets = includeTokens
    ? [
        ...new Set(
          targets.flatMap((address) =>
            tokenScriptHashesFor(address).map((t) => t.hash),
          ),
        ),
      ]
    : [];
  const allTargets = [...targets, ...tokenTargets];
  const subscribed: string[] = [];
  const failed: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const fire = () => {
    if (disposed) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed) onChange();
    }, debounceMs);
  };

  const startedAt = Date.now();

  await Promise.all(
    allTargets.map(async (address) => {
      try {
        await client.subscribe(address, () => {
          // Notifications before the settle window are the subscription's own
          // echo, not news.
          if (Date.now() - startedAt < settleMs) return;
          fire();
        });
        subscribed.push(address);
      } catch {
        failed.push(address);
      }
    }),
  );

  return {
    subscribed,
    failed,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      // Best effort: the client may already be closing with the wallet locked.
      await Promise.all(
        subscribed.map((address) =>
          client.unsubscribe(address).catch(() => undefined),
        ),
      );
    },
  };
}
