/**
 * Transaction history with confirmation counts.
 *
 * Only standard ElectrumX methods are used — `blockchain.scripthash.get_history`,
 * `blockchain.transaction.get` (raw hex) and `blockchain.block.header` — so this
 * works against any Radiant ElectrumX server without depending on a proprietary
 * verbose-tx JSON shape.
 *
 * Parsing facts confirmed empirically against radiantjs (see
 * scripts/probe-tx-parse.mjs) rather than assumed:
 *   • `input.prevTxId` is ALREADY in display byte order — do NOT reverse it.
 *     Reversing would make every one of our own spends look like a foreign input.
 *   • `input.outputIndex` indexes the prevout's outputs.
 *   • `input.isNull()` identifies a coinbase input.
 *   • `output.satoshis` is a number; `output.script.toHex()` is the scriptPubKey.
 */
import { p2pkhScript, radiantjs, type ElectrumClient } from "@radiant-core/sdk";
import { verifyTxid } from "./spv";
import type { ScannedAddress } from "./wallet";

export interface HistoryEntry {
  txid: string;
  /** Block height, or 0 while still in the mempool. */
  height: number;
  /** 0 = unconfirmed. 1 = in the tip block. */
  confirmations: number;
  /** Block time (unix seconds) when confirmed. */
  time?: number;
  direction: "received" | "sent" | "self";
  /** Signed net effect on this wallet, in photons. */
  net: bigint;
  /**
   * The address a sent payment paid: its first ordinary address output that is
   * not this wallet's. Absent for any other row, and when there is none, as in
   * a token transfer.
   */
  paidTo?: string;
  /** Only set when every input belongs to us (i.e. a normal send). */
  fee?: bigint;
  /**
   * True when this row's body and every previous transaction it reads hashed to
   * their txids, so its amounts are the chain's. A merkle proof covers only the
   * txid, so a row that is not bound must never show as proven.
   */
  bound: boolean;
  /**
   * True when an SPV merkle proof tied this transaction to a header whose chain was
   * verified back to the pinned checkpoint. Undefined means "not checked" (still
   * pending, older than the checkpoint, or skipped) — never "checked and failed".
   */
  verified?: boolean;
  /** Why verification did not happen. */
  verifyNote?: string;
}

interface HistoryRow {
  tx_hash: string;
  height: number;
}

/** A plain pay-to-address output: a token's script starts the same and goes on. */
const PAY_TO_ADDRESS = /^76a914[0-9a-f]{40}88ac$/;

/** Read the block timestamp out of an 80-byte header hex string. */
export function headerTime(headerHex: string): number | undefined {
  if (!headerHex || headerHex.length < 144) return undefined;
  const offset = 68 * 2; // the time field starts at byte 68
  const slice = headerHex.slice(offset, offset + 8);
  if (!/^[0-9a-fA-F]{8}$/.test(slice)) return undefined;
  const le = slice.match(/../g)!.reverse().join("");
  const seconds = parseInt(le, 16);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const i = cursor++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export interface LoadHistoryOptions {
  /** How many transactions to describe in detail. Default 25. */
  limit?: number;
  onProgress?: (message: string) => void;
  /**
   * The rows of the last load, for a reload. They stand in for what the server
   * does not answer this time.
   */
  last?: HistoryEntry[] | null;
}

export interface LoadHistoryResult {
  entries: HistoryEntry[];
  /** The server's chain tip; null when it did not say. */
  tipHeight: number | null;
  /** Total transactions seen across all addresses, before the limit; null when that is not known this time. */
  totalKnown: number | null;
  /** False when the server left a list of payments, or a payment, unanswered. */
  complete: boolean;
}

/**
 * Build a confirmation-annotated history for the wallet.
 * A row that cannot be resolved is skipped rather than breaking the whole list.
 */
export async function loadHistory(
  client: ElectrumClient,
  addresses: ScannedAddress[],
  options: LoadHistoryOptions = {},
): Promise<LoadHistoryResult> {
  const limit = options.limit ?? 25;
  const { onProgress, last } = options;

  // scriptPubKey hex -> owning address, for every address we watch.
  const ourScripts = new Set<string>();
  for (const entry of addresses) {
    try {
      ourScripts.add(p2pkhScript(entry.key.address));
    } catch {
      /* skip unusable address */
    }
  }

  onProgress?.("Loading transaction history…");
  const used = addresses.filter((a) => a.used);
  let complete = true;
  const perAddress = await mapLimit(used, 4, (a) =>
    client.getHistory(a.key.address).catch(() => {
      complete = false;
      return [] as unknown[];
    }),
  );

  const heights = new Map<string, number>();
  for (const rows of perAddress) {
    for (const raw of rows as HistoryRow[]) {
      if (!raw?.tx_hash) continue;
      const previous = heights.get(raw.tx_hash);
      if (previous === undefined || raw.height > previous) {
        heights.set(raw.tx_hash, raw.height);
      }
    }
  }

  const tipResp = await client
    .request<{ height: number }>("blockchain.headers.subscribe")
    .catch(() => null);
  const reported = Number(tipResp?.height);
  // Unknown rather than 0: a 0 put the wallet a whole chain behind the cross-check.
  const tipHeight = Number.isFinite(reported) && reported > 0 ? reported : null;

  // In a block: at least one, even when the tip is unknown.
  const confirmationsAt = (height: number) =>
    height <= 0 ? 0 : tipHeight !== null && tipHeight >= height ? tipHeight - height + 1 : 1;

  // Part of a list would drop rows, so the last ones stay as they are.
  if (!complete && last) {
    const entries = last.map((row) => ({ ...row, confirmations: confirmationsAt(row.height) }));
    return { entries, tipHeight, totalKnown: null, complete };
  }

  const totalKnown = heights.size;
  // Mempool first, newest blocks after. In the mempool, 0 means the inputs are
  // confirmed and -1 that one is not; -1 used to sort last and drop off the list.
  const rank = (height: number) => (height <= 0 ? Number.MAX_SAFE_INTEGER : height);
  const ordered = [...heights.entries()]
    .sort((a, b) => rank(b[1]) - rank(a[1]))
    .slice(0, limit);

  const txCache = new Map<string, any>();
  const timeCache = new Map<number, number | undefined>();

  async function getTx(txid: string): Promise<any | null> {
    if (txCache.has(txid)) return txCache.get(txid);
    try {
      const hex = await client.getTransaction(txid);
      // A body that does not hash to its txid is the server's invention, and
      // the amounts read from it would sit next to a proof of the real txid.
      if (typeof hex !== "string" || !(await verifyTxid(hex, txid))) {
        txCache.set(txid, null);
        return null;
      }
      const parsed = new radiantjs.Transaction(hex);
      txCache.set(txid, parsed);
      return parsed;
    } catch {
      txCache.set(txid, null);
      return null;
    }
  }

  async function getTime(height: number): Promise<number | undefined> {
    if (height <= 0) return undefined;
    if (timeCache.has(height)) return timeCache.get(height);
    let value: number | undefined;
    try {
      const headerHex = await client.request<string>(
        "blockchain.block.header",
        height,
      );
      value = headerTime(headerHex);
    } catch {
      value = undefined;
    }
    timeCache.set(height, value);
    return value;
  }

  onProgress?.(`Reading ${ordered.length} transaction(s)…`);
  const entries: HistoryEntry[] = [];

  for (const [txid, height] of ordered) {
    const before = last?.find((entry) => entry.txid === txid);
    /** Its row as last read, at the height it has now. */
    const keep = async (row: HistoryEntry) =>
      entries.push({
        ...row,
        height,
        confirmations: confirmationsAt(height),
        time: row.height === height ? row.time : await getTime(height),
      });
    const tx = await getTx(txid);
    if (!tx) {
      complete = false;
      if (before) await keep(before);
      continue;
    }

    let received = 0n;
    for (const output of tx.outputs) {
      if (ourScripts.has(output.script.toHex())) {
        received += BigInt(output.satoshis ?? 0);
      }
    }

    let spent = 0n;
    let allInputsOurs = true;
    let totalIn = 0n;
    let anyInput = false;
    // Whether every previous transaction this row reads was available and real.
    let bound = true;

    for (const input of tx.inputs) {
      if (input.isNull?.()) {
        allInputsOurs = false;
        continue;
      }
      anyInput = true;
      // prevTxId is already in display order (verified empirically).
      // Convert without relying on a `Buffer` global, which is not guaranteed
      // inside the Android WebView.
      const prevTxid: string =
        typeof input.prevTxId === "string"
          ? input.prevTxId
          : Array.from(input.prevTxId as Uint8Array)
              .map((b: number) => b.toString(16).padStart(2, "0"))
              .join("");
      const prev = await getTx(prevTxid);
      const prevOut = prev?.outputs?.[input.outputIndex];
      if (!prevOut) {
        allInputsOurs = false;
        bound = false;
        continue;
      }
      const value = BigInt(prevOut.satoshis ?? 0);
      totalIn += value;
      if (ourScripts.has(prevOut.script.toHex())) spent += value;
      else allInputsOurs = false;
    }

    // Read in full before: its amounts are the chain's, and these may not be.
    if (!bound && before?.bound) {
      await keep(before);
      continue;
    }

    const net = received - spent;
    const direction: HistoryEntry["direction"] =
      net > 0n ? "received" : net < 0n ? "sent" : "self";

    let fee: bigint | undefined;
    if (anyInput && allInputsOurs && direction === "sent") {
      const totalOut = tx.outputs.reduce(
        (sum: bigint, o: any) => sum + BigInt(o.satoshis ?? 0),
        0n,
      );
      const computed = totalIn - totalOut;
      if (computed > 0n) fee = computed;
    }

    let paidTo: string | undefined;
    if (direction === "sent") {
      const paid = tx.outputs.find((o: any) => {
        const script = o.script.toHex();
        return PAY_TO_ADDRESS.test(script) && !ourScripts.has(script);
      });
      if (paid) paidTo = String(paid.script.toAddress("livenet"));
    }

    entries.push({
      txid,
      height,
      confirmations: confirmationsAt(height),
      time: await getTime(height),
      direction,
      net,
      paidTo,
      fee,
      bound,
    });
  }

  return { entries, tipHeight, totalKnown, complete };
}
