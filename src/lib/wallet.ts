/**
 * Wallet engine: HD discovery, balance aggregation and ref-safe payments.
 *
 * Design notes that matter for correctness:
 *
 * 1. RADIANT REFS. A UTXO that carries a Glyph FT/NFT has an
 *    OP_PUSHINPUTREF-family opcode inside its output script. Spending such a
 *    UTXO as ordinary fee funding BURNS the token. Every funding path here goes
 *    through the SDK's `selectRxdFunding`, which screens candidates by both
 *    indexer-reported refs and a local opcode scan.
 *
 * 2. SIGNING ORDER. `buildTx` picks the signing key by INPUT INDEX
 *    (`privKeys[index]`), not by matching the address. The wif array therefore
 *    must stay exactly parallel to the inputs array. We build both together in
 *    one pass so they can never drift.
 *
 * 3. CHANGE. `buildTx` sends change to a single address. We point it at the
 *    first unused address of the BIP44 change chain, which the scanner already
 *    watches, so change is never stranded.
 */
import {
  DUST_LIMIT,
  ElectrumClient,
  HDWallet,
  buildTx,
  estimateFee,
  filterFundingCandidates,
  ftScript,
  nftScript,
  p2pkhScript,
  radiantjs,
  scriptHash,
  selectRxdFunding,
  zeroRefs,
  type DerivedKey,
  type NetworkName,
  type Utxo,
} from "@radiant-core/sdk";
import { autoCandidates, crossCheckCandidates, findServer } from "./servers";
import { LEGACY_COIN_TYPE, RADIANT_COIN_TYPE, type WalletSecrets } from "./vault";

export const GAP_LIMIT = 20;
/**
 * Safety bound on one chain's scan, against a server that claims history on
 * every address; far beyond real use. Reaching it is an error, not a cut-off:
 * a cut-off hands out an address the scan never read, and whatever arrives
 * there stays invisible.
 */
export const HARD_ADDRESS_CAP = 2_000;
export const MIN_FEE_RATE = 10_000n;
/**
 * The SDK refuses a fee above 20,000 photons/byte (plus a 20% margin) as a
 * likely units mistake, so no tier may go higher. Radiant's 10,000 floor is
 * normally enough.
 */
export const FAST_FEE_RATE = 20_000n;

/** Fee tiers the send screens offer. */
export const FEE_TIERS: readonly { label: string; rate: bigint; note: string }[] = [
  { label: "Standard", rate: MIN_FEE_RATE, note: "~10k photons/byte" },
  { label: "Fast", rate: FAST_FEE_RATE, note: "~20k photons/byte" },
];

/** 36 zero bytes — the wildcard ref the indexer keys token scripts under. */
export const ZERO_REF = "00".repeat(36);

/**
 * The zeroed-ref scripthash variants for one address, under which ElectrumX
 * indexes its Glyph token outputs (not under its P2PKH hash). The scan counts
 * history on these as activity, and subscribing to them makes incoming tokens
 * appear in real time — see liveUpdates.ts.
 */
export function tokenScriptHashesFor(
  address: string,
): { kind: "nft" | "ft"; hash: string }[] {
  return (["nft", "ft"] as const).map((kind) => ({
    kind,
    hash: scriptHash(
      zeroRefs(
        kind === "nft"
          ? nftScript(address, ZERO_REF)
          : ftScript(address, ZERO_REF),
      ),
    ),
  }));
}

export interface ScannedAddress {
  key: DerivedKey;
  used: boolean;
  change: number;
}

export interface OwnedUtxo extends Utxo {
  ownerAddress: string;
  ownerWif: string;
  ownerIndex: number;
  ownerChange: number;
}

export interface ScanResult {
  addresses: ScannedAddress[];
  utxos: OwnedUtxo[];
  confirmed: bigint;
  unconfirmed: bigint;
  total: bigint;
  /** UTXOs deliberately excluded from funding because they carry a token ref. */
  tokenUtxoCount: number;
  nextReceive: DerivedKey;
  nextChange: DerivedKey;
}

export interface PaymentPlan {
  hex: string;
  txid: string;
  fee: bigint;
  inputsUsed: number;
  inputValue: bigint;
  /** The change output's value, 0n for a sweep. */
  change: bigint;
}

/** Run `fn` over `items` with bounded concurrency. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const i = cursor++;
        if (i >= items.length) return;
        results[i] = await fn(items[i], i);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export interface Connection {
  client: ElectrumClient;
  endpoint: string;
  /** True when this endpoint is one of the curated, handshake-verified nodes. */
  verified: boolean;
  /** Administrator grouping, used for independent cross-checks. */
  operator: string;
  /**
   * Raw `server.version` reply from the endpoint that answered (ElectrumX sends
   * `[banner, protocol]`). Carried here so callers can show *what* responded
   * without a second round trip — ElectrumX rejects a repeat handshake.
   */
  serverVersion?: unknown;
}

/**
 * How long the whole connection sequence may take.
 *
 * These are deliberately tighter than a browser default: several endpoints are
 * tried in turn, so a generous per-host timeout multiplies into a long silence.
 * Budgeting the sequence means "no network" surfaces in ~20s, not ~70s.
 */
export const CONNECT_TIMEOUT_MS = 7_000;
export const HANDSHAKE_TIMEOUT_MS = 4_000;
export const CONNECT_BUDGET_MS = 20_000;
/** Never start an attempt that cannot finish inside the remaining budget. */
const MIN_ATTEMPT_MS = 3_000;

export interface ConnectOptions {
  /** Override the endpoints to try (tests, diagnostics). */
  candidates?: string[];
  connectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  budgetMs?: number;
}

/** `wss://host:port` -> `host` for readable messages. */
function hostOf(url: string): string {
  return url.replace(/^wss?:\/\//, "").replace(/[:/].*$/, "");
}

/**
 * Build a failure the user can act on.
 *
 * A WebSocket error carries no reason — the browser hides DNS vs refused vs
 * blocked for security — so this reports what was tried and the usual causes
 * instead of inventing a specific one.
 */
export function connectFailureMessage(
  network: NetworkName,
  errors: string[],
): string {
  const offline =
    typeof navigator !== "undefined" && navigator.onLine === false;
  if (offline) {
    return "You're offline. Connect to Wi-Fi or mobile data, then try again.";
  }
  const lines = [
    `Couldn't reach a Radiant ${network} server.`,
    "Your connection may be down, or a firewall/VPN may be blocking it.",
  ];
  if (errors.length > 0) lines.push("", ...errors.slice(0, 4));
  return lines.join("\n");
}

/**
 * Connect to the first ElectrumX server that completes a handshake.
 * A dead endpoint is skipped, and the whole sequence is bounded by a budget.
 */
export async function connect(
  network: NetworkName,
  preferred?: string,
  onAttempt?: (url: string) => void,
  options: ConnectOptions = {},
): Promise<Connection> {
  const {
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
    budgetMs = CONNECT_BUDGET_MS,
  } = options;

  const candidates = options.candidates ?? autoCandidates(network, preferred);
  if (candidates.length === 0) {
    throw new Error(`No Radiant ${network} server is configured.`);
  }

  const startedAt = Date.now();
  const errors: string[] = [];

  for (const url of candidates) {
    const remaining = budgetMs - (Date.now() - startedAt);
    if (remaining < MIN_ATTEMPT_MS) {
      errors.push(`${hostOf(url)}: skipped, out of time`);
      break;
    }

    onAttempt?.(url);
    const client = new ElectrumClient({ endpoint: url, reconnect: true });
    try {
      await withTimeout(
        client.connect(),
        Math.min(connectTimeoutMs, remaining),
        "connect",
      );
      const version = await withTimeout(
        // 1.4.2 added blockchain.scripthash.unsubscribe.
        client.serverVersion("rxd-chrome-wallet", ["1.4", "1.4.2"]),
        Math.min(handshakeTimeoutMs, remaining),
        "handshake",
      );
      const entry = findServer(network, url);
      return {
        client,
        endpoint: url,
        verified: entry?.verified ?? false,
        operator: entry?.operator ?? "unknown",
        serverVersion: version,
      };
    } catch (err) {
      // For good: the socket's close has usually scheduled a reconnect already,
      // and that timer reopens a client closed the plain way.
      try {
        closeForGood(client);
      } catch {
        /* ignore */
      }
      errors.push(`${hostOf(url)}: ${(err as Error).message}`);
    }
  }

  throw new Error(connectFailureMessage(network, errors));
}

/**
 * Close a client so it stays closed. The SDK's close() is not final: request()
 * calls connect(), which clears the closed flag and opens a new socket, so work
 * still running on the client (a re-scan, say) carries on over a fresh
 * connection. With connect() failing, that work stops at its next request.
 */
export function closeForGood(client: ElectrumClient): void {
  client.connect = () => Promise.reject(new Error("Connection closed"));
  client.close();
}

export interface TipCheck {
  endpoint: string;
  operator: string;
  height: number;
}

/** How far apart two servers' tips may be before we call it a disagreement. */
export const MAX_TIP_DRIFT = 2;

/**
 * Connections to cross-check peers, kept between polls: the check runs on every
 * refresh, and a new TLS connection each minute bought nothing. Closed on lock.
 */
const tipPeers = new Map<string, ElectrumClient>();
/**
 * Bumped by closeTipPeers. A peer still connecting is not in tipPeers yet, so a
 * lock cannot close it; the cross-check that opened it sees this change instead.
 */
let tipPeersGeneration = 0;

/** Close the cross-check connections. */
export function closeTipPeers(): void {
  tipPeersGeneration++;
  for (const client of tipPeers.values()) {
    try {
      closeForGood(client);
    } catch {
      /* ignore */
    }
  }
  tipPeers.clear();
}

/**
 * Ask a *different operator's* server for its chain tip.
 *
 * Security report MEDIUM-2: the app otherwise trusts a single Electrum server
 * for balances, history and confirmation counts. A lying or badly stale server
 * can therefore fake confirmations. This does not deliver SPV (no merkle/PoW
 * verification) but it does detect gross disagreement between independent
 * operators, which is the cheap 80% of the value.
 *
 * Returns null when no independent server is reachable, or when the wallet
 * locks meanwhile.
 */
export async function crossCheckTip(
  network: NetworkName,
  primaryEndpoint: string,
  timeoutMs = 5_000,
): Promise<TipCheck | null> {
  const generation = tipPeersGeneration;
  // Bounded: at most two peers, each from a DIFFERENT operator, each with a
  // short timeout. This runs on the refresh path, so a dead peer must never cost
  // the user more than ~10s — and the second peer must be a second *opinion*, not
  // a second host belonging to the same administrator (see crossCheckCandidates).
  const candidates = crossCheckCandidates(network, primaryEndpoint);
  // A peer no longer picked (the primary changed) is closed.
  for (const [url, client] of tipPeers) {
    if (candidates.some((entry) => entry.url === url)) continue;
    tipPeers.delete(url);
    try {
      closeForGood(client);
    } catch {
      /* ignore */
    }
  }
  for (const entry of candidates) {
    let client = tipPeers.get(entry.url);
    try {
      if (!client) {
        client = new ElectrumClient({ endpoint: entry.url, reconnect: false });
        await withTimeout(client.connect(), timeoutMs, `connect ${entry.url}`);
        // Locked while this connected: closeTipPeers could not see it.
        if (generation !== tipPeersGeneration) throw new Error("Wallet locked");
        tipPeers.set(entry.url, client);
      }
      const tip = await withTimeout(
        client.request<{ height: number }>("blockchain.headers.subscribe"),
        timeoutMs,
        `tip ${entry.url}`,
      );
      const height = Number(tip?.height);
      if (Number.isFinite(height) && height > 0) {
        return { endpoint: entry.url, operator: entry.operator, height };
      }
    } catch {
      /* try the next independent operator */
    }
    // Locked meanwhile: close this connection and ask no other. tipPeers
    // belongs to the next session now, so it is left alone.
    if (generation !== tipPeersGeneration) {
      try {
        if (client) closeForGood(client);
      } catch {
        /* ignore */
      }
      return null;
    }
    // No usable answer: drop this connection, so the next poll opens a new one.
    tipPeers.delete(entry.url);
    try {
      if (client) closeForGood(client);
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * Walk one BIP44 chain until the gap limit is satisfied.
 * `change` is 0 for the receive chain, 1 for the change chain.
 */
async function scanChain(
  client: ElectrumClient,
  wallet: HDWallet,
  change: number,
  onProgress?: (scanned: number) => void,
): Promise<ScannedAddress[]> {
  const out: ScannedAddress[] = [];
  let start = 0;
  let lastUsed = -1;

  while (true) {
    if (start >= HARD_ADDRESS_CAP) {
      throw new Error(
        `More than ${HARD_ADDRESS_CAP} addresses in use on one chain — this server may be misreporting history`,
      );
    }
    const batch = wallet.deriveRange(start, GAP_LIMIT, change);
    // An address is used when its P2PKH script or one of its token scripts has
    // history: a token sent to a fresh address is activity too. A failed
    // request fails the scan rather than read as "no history".
    const histories = await mapLimit(batch, 6, (k) =>
      Promise.all([
        client.getHistory(k.address),
        ...tokenScriptHashesFor(k.address).map((t) => client.getHistory(t.hash)),
      ]),
    );

    batch.forEach((key, i) => {
      const used = histories[i].some((rows) => rows.length > 0);
      out.push({ key, used, change });
      if (used) lastUsed = key.index;
    });

    start += GAP_LIMIT;
    onProgress?.(out.length);
    // Stop once the gap limit is satisfied past the last activity.
    if (lastUsed < 0) break;
    if (start - lastUsed > GAP_LIMIT) break;
  }

  return out;
}

export interface ScanOptions {
  onProgress?: (message: string) => void;
}

/** Full wallet scan: discover addresses, then collect their UTXOs. */
export async function scanWallet(
  client: ElectrumClient,
  wallet: HDWallet,
  options: ScanOptions = {},
): Promise<ScanResult> {
  const { onProgress } = options;

  onProgress?.("Discovering receive addresses…");
  const receive = await scanChain(client, wallet, 0, (n) =>
    onProgress?.(`Scanning receive addresses (${n})…`),
  );

  onProgress?.("Discovering change addresses…");
  const changeChain = await scanChain(client, wallet, 1, (n) =>
    onProgress?.(`Scanning change addresses (${n})…`),
  );

  const all = [...receive, ...changeChain];
  const used = all.filter((a) => a.used);

  onProgress?.(`Reading ${used.length} active address(es)…`);
  // A failed request fails the scan rather than read as "no coins here".
  const unspentPerAddress = await mapLimit(used, 4, (entry) =>
    client.listUnspent(entry.key.address),
  );

  const utxos: OwnedUtxo[] = [];
  used.forEach((entry, i) => {
    for (const u of unspentPerAddress[i]) {
      utxos.push({
        ...u,
        ownerAddress: entry.key.address,
        ownerWif: entry.key.wif,
        ownerIndex: entry.key.index,
        ownerChange: entry.change,
      });
    }
  });

  let confirmed = 0n;
  let unconfirmed = 0n;
  let tokenUtxoCount = 0;
  for (const u of utxos) {
    if ((u.refs?.length ?? 0) > 0) tokenUtxoCount++;
    if ((u.height ?? 0) > 0) confirmed += u.value;
    else unconfirmed += u.value;
  }

  // scanChain stops only once GAP_LIMIT unused addresses follow the last used
  // one, so both of these are addresses the scan has read.
  const nextReceive = receive.find((a) => !a.used)?.key;
  const nextChange = changeChain.find((a) => !a.used)?.key;
  if (!nextReceive || !nextChange) {
    throw new Error("Internal error: the scan found no unused address");
  }

  return {
    addresses: all,
    utxos,
    confirmed,
    unconfirmed,
    total: confirmed + unconfirmed,
    tokenUtxoCount,
    nextReceive,
    nextChange,
  };
}

/** The HD wallet a vault's secrets describe. */
export function walletFor(
  secrets: Pick<WalletSecrets, "mnemonic" | "network" | "coinType" | "bip39Passphrase" | "account">,
  coinType = secrets.coinType ?? RADIANT_COIN_TYPE,
): HDWallet {
  return HDWallet.fromMnemonic(secrets.mnemonic, {
    network: secrets.network,
    coinType,
    passphrase: secrets.bip39Passphrase ?? "",
    account: secrets.account ?? 0,
  });
}

/* ------------------------------------------------- derivation detection --- */

/** Addresses per chain probed when guessing a seed's derivation. */
export const DETECT_ADDRESSES = 20;

/** The whole restore probe's time limit, while the user waits. */
const DETECT_TIMEOUT_MS = 15_000;

export interface CoinTypeGuess {
  /** Coin type to derive with: 512 (current) or 0 (pre-512 wallets). */
  coinType: number;
  /** History rows seen per candidate coin type, across both chains. */
  hits: Record<number, number>;
  /**
   * True when the server did not answer every request in time, so the two sets
   * were not really compared.
   */
  inconclusive: boolean;
}

export interface DetectOptions {
  bip39Passphrase?: string;
  account?: number;
  /** The whole probe's time limit. */
  timeoutMs?: number;
}

/**
 * Work out which SLIP-44 coin type a recovery phrase was derived under.
 *
 * The same phrase under coin type 512 and coin type 0 yields two *disjoint*
 * address sets, and there is no offline way to tell which one a wallet used.
 * The only honest test is to ask the chain: derive the first
 * {@link DETECT_ADDRESSES} addresses of both the receive and change chains for
 * each candidate and count history rows. An old wallet shows activity on 0 and
 * silence on 512 — which is precisely the question "why is my restored wallet
 * empty?".
 *
 * Both chains are probed because a wallet that has only ever *sent* keeps its
 * remaining funds on `…/1/i`; checking the receive chain alone would call such a
 * seed unused.
 *
 * Never throws: a server that does not answer every request in time gives the
 * default marked `inconclusive`, because a failed probe must not block a
 * restore. Settings can switch it later.
 */
export async function detectCoinType(
  client: ElectrumClient,
  mnemonic: string,
  network: NetworkName,
  options: DetectOptions = {},
): Promise<CoinTypeGuess> {
  const candidates = [RADIANT_COIN_TYPE, LEGACY_COIN_TYPE];
  const hits: Record<number, number> = { [RADIANT_COIN_TYPE]: 0, [LEGACY_COIN_TYPE]: 0 };
  // One unanswered request is enough: "no activity" would then be a guess.
  let unanswered = 0;

  const probe = async () => {
    for (const coinType of candidates) {
      let wallet: HDWallet;
      try {
        wallet = walletFor(
          { mnemonic, network, bip39Passphrase: options.bip39Passphrase, account: options.account },
          coinType,
        );
      } catch {
        continue;
      }
      const keys = [0, 1].flatMap((change) =>
        wallet.deriveRange(0, DETECT_ADDRESSES, change),
      );
      const rows = await mapLimit(keys, 6, async (key) => {
        try {
          return (await client.getHistory(key.address)).length;
        } catch {
          unanswered++;
          return 0;
        }
      });
      hits[coinType] = rows.reduce((sum, n) => sum + n, 0);
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    probe().then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), options.timeoutMs ?? DETECT_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);

  const inconclusive = !finished || unanswered > 0;
  // Only move off the default when the legacy set is strictly busier: both-empty
  // (a fresh phrase) and activity-in-both (impossible in practice) stay on 512.
  const coinType =
    !inconclusive && hits[LEGACY_COIN_TYPE] > hits[RADIANT_COIN_TYPE]
      ? LEGACY_COIN_TYPE
      : RADIANT_COIN_TYPE;

  return { coinType, hits: { ...hits }, inconclusive };
}

export interface DetectSeedOptions {
  network?: NetworkName;
  server?: string;
  bip39Passphrase?: string;
  account?: number;
  /**
   * Connection budget. Shorter than a normal connect on purpose: this runs while
   * the user waits on the restore screen, and an unreachable server must fall
   * back to the default quickly rather than stall the restore for 20s.
   */
  budgetMs?: number;
  onProgress?: (message: string) => void;
}

/**
 * {@link detectCoinType} with its own short-lived connection, for the restore
 * flow — at that point the wallet is not open yet, so there is no client to
 * borrow. The socket is always closed, including on failure.
 *
 * The probe reveals {@link DETECT_ADDRESSES} addresses of each set to whichever
 * server answers. They are derived from the user's own phrase and mostly unused,
 * but the server does see them — that is stated in the docs and release notes
 * rather than left implicit.
 */
export async function detectSeedDerivation(
  mnemonic: string,
  options: DetectSeedOptions = {},
): Promise<CoinTypeGuess> {
  const network = options.network ?? "mainnet";
  let connection: Connection | null = null;
  try {
    options.onProgress?.("Checking which address set this phrase uses…");
    connection = await connect(network, options.server, undefined, {
      budgetMs: options.budgetMs ?? 10_000,
    });
    return await detectCoinType(connection.client, mnemonic, network, {
      bip39Passphrase: options.bip39Passphrase,
      account: options.account,
    });
  } catch {
    return {
      coinType: RADIANT_COIN_TYPE,
      hits: { [RADIANT_COIN_TYPE]: 0, [LEGACY_COIN_TYPE]: 0 },
      inconclusive: true,
    };
  } finally {
    try {
      if (connection) closeForGood(connection.client);
    } catch {
      /* ignore */
    }
  }
}

export type AddressCheck = { ok: true } | { ok: false; error: string };

/**
 * Validate a destination address.
 *
 * Radiant is a P2PKH/P2SH chain (no SegWit/bech32) with Bitcoin's base58
 * prefixes, and this wallet pays P2PKH only. The address is decoded and its
 * network and type checked. `p2pkhScript` cannot do this: it ignores the type,
 * so a `3…` (P2SH) address came back as a P2PKH script on the script hash,
 * which no key can spend. Mainnet only: testnet support was removed, so a
 * testnet-looking address must be rejected rather than quietly accepted.
 */
export function checkAddress(address: string): AddressCheck {
  const value = address.trim();
  if (!value) return { ok: false, error: "Enter a destination address" };

  let decoded: { network: { name: string }; type: string };
  try {
    decoded = new radiantjs.Address(value);
  } catch {
    return {
      ok: false,
      error: "Not a valid Radiant address (bad checksum or length)",
    };
  }
  if (decoded.network.name !== "livenet") {
    return {
      ok: false,
      error: "That looks like a testnet address — this wallet is mainnet only",
    };
  }
  if (decoded.type !== "pubkeyhash") {
    return { ok: false, error: "Unsupported address type — P2PKH only" };
  }
  return { ok: true };
}

export interface BuildPaymentParams {
  scan: ScanResult;
  to: string;
  amount: bigint;
  feeRate?: bigint;
  network: NetworkName;
}

/**
 * Build and sign a ref-safe RXD payment.
 * Never touches the network — the caller broadcasts.
 */
export function buildPayment({
  scan,
  to,
  amount,
  feeRate = MIN_FEE_RATE,
  network,
}: BuildPaymentParams): PaymentPlan {
  if (amount <= 0n) throw new Error("Amount must be greater than zero");

  const check = checkAddress(to);
  if (!check.ok) throw new Error(check.error);

  const funding: Utxo[] = scan.utxos.map((u) => ({
    txid: u.txid,
    vout: u.vout,
    value: u.value,
    script: u.script,
    height: u.height,
    refs: u.refs,
  }));

  // Max spends every spendable output with no change. Coin selection always
  // keeps room for a change output, so it can never reach that amount.
  const sweep = amount === maxSendable(scan, feeRate);

  // Throws InsufficientFundsError / TokenBurnGuardError from the SDK.
  const selection = sweep
    ? { inputs: filterFundingCandidates(funding), change: 0n }
    : selectRxdFunding(funding, amount, feeRate, {
        baseOutputCount: 1,
        withChange: true,
      });

  // Preserve selection order — it defines the signing-key order.
  const chosen = selection.inputs.map((selected) => {
    const match = scan.utxos.find(
      (u) => u.txid === selected.txid && u.vout === selected.vout,
    );
    if (!match) {
      throw new Error(
        "Internal error: selected UTXO is not owned by this wallet",
      );
    }
    return match;
  });

  const built = buildTx({
    // Change destination: an already-watched, unused change-chain address.
    address: scan.nextChange.address,
    wif: chosen.map((u) => u.ownerWif),
    inputs: chosen.map((u) => ({
      txid: u.txid,
      vout: u.vout,
      value: u.value,
      script: u.script,
    })),
    outputs: [{ script: p2pkhScript(to.trim()), value: amount }],
    feeRate,
    addChange: !sweep,
    network,
  });

  const inputValue = chosen.reduce((sum, u) => sum + u.value, 0n);
  const outputValue = built.outputs.reduce((sum, o) => sum + o.value, 0n);
  const fee = inputValue - outputValue;

  if (fee < 0n) throw new Error("Internal error: negative fee");

  return {
    hex: built.hex,
    txid: built.txid,
    fee,
    inputsUsed: chosen.length,
    inputValue,
    // What the transaction pays back, not coin selection's estimate of it.
    change: outputValue - amount,
  };
}

export interface PaymentOutput {
  address: string;
  value: bigint;
  /** True when the address is one of this wallet's. */
  own: boolean;
}

/**
 * What a signed payment does, read from its bytes: each output's address and
 * value, and the fee. The review sheet shows this rather than the form the
 * payment was built from.
 */
export function describePayment(
  plan: PaymentPlan,
  scan: ScanResult,
): { outputs: PaymentOutput[]; fee: bigint } {
  const own = new Set([
    ...scan.addresses.map((a) => a.key.address),
    scan.nextReceive.address,
    scan.nextChange.address,
  ]);
  const tx = new radiantjs.Transaction(plan.hex);
  const outputs: PaymentOutput[] = tx.outputs.map(
    (o: { script: { toAddress(network: string): unknown }; satoshis: number }) => {
      const decoded = o.script.toAddress("livenet");
      const address = decoded ? String(decoded) : "";
      return { address, value: BigInt(o.satoshis), own: own.has(address) };
    },
  );
  const paid = outputs.reduce((sum, o) => sum + o.value, 0n);
  return { outputs, fee: plan.inputValue - paid };
}

/**
 * The most this wallet can send in one payment at `feeRate`, or 0n: every
 * spendable output in, one output, no change. The fee is the SDK's per-input
 * size estimate plus the 20 bytes of margin buildTx adds to its own, so the
 * real rate never falls below `feeRate`. buildPayment sends exactly this
 * amount without change.
 */
export function maxSendable(scan: ScanResult, feeRate: bigint): bigint {
  const spendable = filterFundingCandidates(scan.utxos);
  if (spendable.length === 0) return 0n;
  const total = spendable.reduce((sum, u) => sum + u.value, 0n);
  const max = total - estimateFee(spendable.length, 1, feeRate, 20n);
  return max >= DUST_LIMIT ? max : 0n;
}

/** A broadcast that failed. The transaction may still have reached the network. */
export class BroadcastError extends Error {
  readonly txid: string;
  constructor(message: string, txid: string) {
    super(message);
    this.name = "BroadcastError";
    this.txid = txid;
  }
}

/**
 * Broadcast a signed transaction and return its txid. The server must answer
 * with the txid the wallet computed. The node's "transaction already in block
 * chain" means it is out; the SDK looks for that text without its spaces, so
 * never matches it. Any other failure is a BroadcastError.
 */
export async function broadcastSigned(
  client: ElectrumClient,
  hex: string,
  txid: string,
): Promise<string> {
  let reply: unknown;
  try {
    reply = await client.broadcastTx(hex);
  } catch (e) {
    const message = (e as Error)?.message || String(e);
    if (/transaction already in block ?chain/i.test(message)) return txid;
    throw new BroadcastError(message, txid);
  }
  // "" is the SDK's own already-in-chain answer.
  if (reply !== "" && String(reply).toLowerCase() !== txid) {
    throw new BroadcastError(
      `The server answered with transaction ${String(reply)}, not ${txid}`,
      txid,
    );
  }
  return txid;
}

/** Broadcast a payment, returning the txid the wallet computed. */
export async function broadcast(
  client: ElectrumClient,
  plan: PaymentPlan,
): Promise<string> {
  return broadcastSigned(client, plan.hex, plan.txid);
}
