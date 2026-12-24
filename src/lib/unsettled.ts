import type { ElectrumClient, HDWallet } from "@radiant-core/sdk";
import { RECORD_PREFIX, paymentRecordStore } from "./paymentRecordStore";
import { verifyTxid } from "./spv";

/**
 * Payments sent without a good answer: the broadcast failed, or the wallet was
 * locked or closed before it was answered. One may still have gone out, and once
 * the next refresh shows its change, a new payment is built from that change and
 * pays twice. So nothing new is built until the server says what happened, and
 * what it says of a payment that went out stands until the user was told. Kept in
 * the app's private storage (paymentRecordStore.ts), so that a lock or a restart does
 * not forget them; deleting the wallet does, with everything else the app stored. The
 * record is written before the broadcast, and on Android it is on disk before the
 * broadcast is sent. One that cannot be written does not stop a payment; one that
 * cannot be read does, as there may be a payment to ask about.
 */

/** The same in memory, for storage that cannot be used. */
const unsettled = new Map<string, string>();

/** One wallet on one network, told apart by what is public: its first receive address. */
function keyOf(wallet: HDWallet): string {
  return `${RECORD_PREFIX}${wallet.network}.${wallet.deriveKey(0).address}`;
}

/** Throws when the storage cannot be read. */
async function read(key: string): Promise<string | null> {
  const known = unsettled.get(key);
  if (known) return known;
  const stored = await paymentRecordStore.get(key);
  return stored !== null && /^[0-9a-f]{64}$/.test(stored) ? stored : null;
}

/** Resolves once the record is written, or cannot be: the payment waits for this. */
export async function markUnsettled(wallet: HDWallet, txid: string): Promise<void> {
  const key = keyOf(wallet);
  unsettled.set(key, txid);
  try {
    await paymentRecordStore.set(key, txid);
  } catch {
    /* the copy in memory still stands */
  }
}

/** This payment needs no more asking about. Another one, marked since, stays. */
export async function forgetUnsettled(wallet: HDWallet, txid: string): Promise<void> {
  const key = keyOf(wallet);
  if (unsettled.get(key) === txid) unsettled.delete(key);
  try {
    await paymentRecordStore.removeIf(key, txid);
  } catch {
    /* the next review asks about it again */
  }
}

const UNKNOWN_TX = /no such mempool or blockchain transaction/i;

/**
 * The txid of an earlier payment that did go out, or null when there is none or
 * the server has never seen it, so another may be built. One that went out stays
 * unsettled until `forgetUnsettled`. Throws when it cannot be told, or the record
 * cannot be read; the payment then stays unsettled too.
 */
export async function earlierPaymentSent(
  client: ElectrumClient,
  wallet: HDWallet,
): Promise<string | null> {
  const txid = await read(keyOf(wallet));
  if (!txid) return null;
  let raw: unknown;
  try {
    raw = await client.request("blockchain.transaction.get", txid);
  } catch (e) {
    if (!UNKNOWN_TX.test((e as Error)?.message ?? "")) throw e;
    await forgetUnsettled(wallet, txid);
    return null;
  }
  // Only a server that received it can produce bytes that hash to its txid.
  if (typeof raw !== "string" || !(await verifyTxid(raw, txid))) {
    throw new Error("the server's copy of it does not match");
  }
  return txid;
}
