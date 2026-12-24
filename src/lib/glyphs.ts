/**
 * Glyph token data layer: discovery, balances and metadata.
 *
 * Wire protocol facts below were pinned EMPIRICALLY by scripts/probe-glyphs.mjs
 * against wss://rxdexplorer.com (ElectrumX 1.4.1) on 2026-11-26 — do not
 * "correct" them from documentation alone:
 *
 * 1. DISCOVERY. Token outputs are indexed under the scripthash of their script
 *    with the 36-byte ref operand ZEROED. To find an address's tokens, query
 *    listunspent for scriptHash(zeroRefs(nftScript(addr, ZERO_REF))) and the
 *    ftScript variant. The zeroed-FT form is the P2PKH-prefixed covenant
 *    (76a914…88ac bd d0 <ref> de c0e9aa…), NOT a bare d0 script.
 *
 * 2. REF FORMATS differ per RPC. listunspent reports refs as
 *    "<display txid>i<vout>" (and type "single" for NFTs); blockchain.ref.get
 *    only resolves "<display txid><4-byte BIG-endian vout hex>" — the packed
 *    little-endian packRef form returns an empty list. unpackRef/packRef are
 *    therefore for ON-CHAIN script operands, never for ref.get arguments.
 *
 * 3. METADATA. The reveal transaction MAY carry a `03 67 6c 79` ("gly") push
 *    followed by a CBOR payload in an input scriptSig — but bare mints omit it
 *    entirely (probe: 5eeb0648… has no envelope). Absence is normal, not an
 *    error. Payload shape (probe: "Fabled Longbow"):
 *    { v, p: [protocolIds], name, desc, attrs, main: { t: mime, b: bytes } }.
 *
 * Safety invariants:
 *   • Every TokenUtxo script, ref and value is READ from the output in its own
 *    transaction, whose bytes must hash to its txid, and the script must hash
 *    back to the zeroed scripthash we queried — a lying server can neither
 *    sneak us a foreign script to sign later nor name a ref we do not hold.
 *   • Decoded CBOR is size-capped and icons are limited to raster MIME types
 *    rendered via data: URI. SVG/markup is a WebView XSS surface and is
 *    dropped here, at the boundary, not in the UI.
 *   • Identity is the REF, never name/ticker — two tokens can share a string.
 */
import {
  buildTx,
  filterFundingCandidates,
  ftScript,
  nftScript,
  parseFtScript,
  parseNftScript,
  radiantjs,
  scriptHash,
  selectRxdFunding,
  zeroRefs,
  type ElectrumClient,
  type NetworkName,
  type Utxo,
} from "@radiant-core/sdk";
import { verifyTxid } from "./spv";
import { getItem, keysWithPrefix, removeItem, setItem, sizeWithPrefix } from "./storage";
import { decode as cborDecode } from "cbor-x";
import {
  broadcastSigned,
  checkAddress,
  tokenScriptHashesFor,
  ZERO_REF,
  type ScanResult,
  type ScannedAddress,
} from "./wallet";

// Defined with the scan, which counts token outputs as address activity.
export { tokenScriptHashesFor, ZERO_REF };

export type TokenKind = "ft" | "nft";

export interface TokenUtxo {
  txid: string;
  vout: number;
  value: bigint;
  height?: number;
  /** On-chain token script, rebuilt locally and scripthash-verified. */
  script: string;
  /** Packed 72-hex ref (on-chain operand form). */
  ref: string;
  /** Display ref "txid:vout" — the token's identity key everywhere in the UI. */
  refDisplay: string;
  kind: TokenKind;
  ownerAddress: string;
  ownerWif: string;
  ownerIndex: number;
  ownerChange: number;
}

export interface GlyphMetadata {
  name?: string;
  ticker?: string;
  description?: string;
  /** Glyph protocol ids from the payload's `p` field (1=FT, 2=NFT, 5=mutable…). */
  protocols: number[];
  attrs?: Record<string, unknown>;
  /** data: URI for a raster icon only (png/jpeg/gif/webp), size-capped. */
  iconDataUri?: string;
}

/** Glyph protocol ids (payload `p` array), as Photonic's protocols.ts numbers them. */
const PROTOCOL_LABELS: Record<number, string> = {
  1: "Fungible",
  2: "Unique",
  3: "Data",
  4: "Mineable",
  5: "Mutable",
  6: "Burn",
  7: "Container",
  8: "Encrypted",
  9: "Timelocked",
  10: "Authority",
  11: "WAVE name",
};

/** The badge for a protocol id from a payload's `p` array. */
export function protocolLabel(id: number): string {
  return PROTOCOL_LABELS[id] ?? `p:${id}`;
}

export interface TokenBalance {
  ref: string;
  refDisplay: string;
  kind: TokenKind;
  /** FT: token amount in base units (== summed photons). NFT: 1n. */
  amount: bigint;
  /** RXD photons riding on these UTXOs — locked, not spendable as plain RXD. */
  lockedPhotons: bigint;
  utxos: TokenUtxo[];
  metadata?: GlyphMetadata;
}

export interface TokenScanResult {
  tokens: TokenBalance[];
  utxos: TokenUtxo[];
  lockedPhotons: bigint;
}

/** Run `fn` over `items` with bounded concurrency (mirrors wallet.ts). */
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

/* ------------------------------------------------------------ refs ------ */

/**
 * Parse the ref formats servers actually send: listunspent's "txid{i}vout",
 * plus the "txid:vout" and "txid_vout" spellings used by the REST API.
 * Returns null for anything else (including packed 72-hex — use unpackRef).
 */
export function parseServerRef(
  ref: string,
): { txid: string; vout: number } | null {
  const m = ref
    .trim()
    .toLowerCase()
    .match(/^([0-9a-f]{64})[:i_](\d{1,10})$/);
  if (!m) return null;
  const vout = Number(m[2]);
  return Number.isSafeInteger(vout) ? { txid: m[1], vout } : null;
}

/**
 * blockchain.ref.get argument: display-order txid concatenated with the vout
 * as 4-byte BIG-endian hex. Pinned by probe-glyphs.mjs — the little-endian
 * packRef form resolves to an empty location list on ElectrumX 1.4.1.
 */
export function refGetArg(txid: string, vout: number): string {
  return `${txid.toLowerCase()}${(vout >>> 0).toString(16).padStart(8, "0")}`;
}

/* -------------------------------------------------------- discovery ----- */

interface TokenQuery {
  entry: ScannedAddress;
  kind: TokenKind;
  /** Zeroed-ref scripthash the indexer keys this address's tokens under. */
  hash: string;
}

/**
 * Outputs read from transactions whose bytes hashed to their txids, by
 * "txid:vout". An output never changes, so a re-scan does not fetch it again.
 */
const verifiedOutputs = new Map<string, { script: string; value: bigint } | null>();

async function verifiedOutput(
  client: ElectrumClient,
  txid: string,
  vout: number,
): Promise<{ script: string; value: bigint } | null> {
  const key = `${txid}:${vout}`;
  const known = verifiedOutputs.get(key);
  if (known !== undefined) return known;
  let raw: unknown;
  try {
    raw = await client.request<string>("blockchain.transaction.get", txid, false);
  } catch {
    return null;
  }
  // Not remembered: a refusal now may be a server that answers properly later.
  if (typeof raw !== "string" || !(await verifyTxid(raw, txid))) return null;
  const out = new radiantjs.Transaction(raw).outputs?.[vout];
  const result = out ? { script: out.script.toHex() as string, value: BigInt(out.satoshis) } : null;
  if (verifiedOutputs.size >= 5_000) verifiedOutputs.clear();
  verifiedOutputs.set(key, result);
  return result;
}

/**
 * The token output a listed row points at, read from its own transaction. Tokens
 * are looked up under a script hash with the refs zeroed, so a rebuild with the
 * ref the server names passes whatever that ref is: neither its refs nor its
 * value are taken from the server. Null unless the output is this address's
 * token script of the queried kind.
 */
async function readTokenOutput(
  client: ElectrumClient,
  query: TokenQuery,
  row: Utxo,
): Promise<{ script: string; ref: string; refDisplay: string; value: bigint } | null> {
  const out = await verifiedOutput(client, row.txid, row.vout);
  if (!out || scriptHash(zeroRefs(out.script)) !== query.hash) return null;
  const { ref } = query.kind === "nft" ? parseNftScript(out.script) : parseFtScript(out.script);
  const parts = ref ? refParts(ref) : null;
  if (!ref || !parts) return null;
  return { script: out.script, ref, refDisplay: `${parts.txid}:${parts.vout}`, value: out.value };
}

/** unpackRef without throwing on odd input. */
function refParts(packed: string): { txid: string; vout: number } | null {
  try {
    const buf = hexToBytes(packed);
    if (buf.length !== 36) return null;
    const txid = bytesToHex(buf.slice(0, 32).reverse());
    const vout =
      (buf[32] | (buf[33] << 8) | (buf[34] << 16) | (buf[35] << 24)) >>> 0;
    return { txid, vout };
  } catch {
    return null;
  }
}

/* ------------------------------------------------- bytes (no Buffer) ---- */

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** Chunked btoa — WebView-safe (no Buffer global, see history.ts). */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/* ---------------------------------------------------- metadata layer ---- */

/** Cap before CBOR-decoding — glyph data can embed megabytes of icon blobs. */
export const MAX_PAYLOAD_BYTES = 2_000_000;

/** Raster icon cap above the ~96 KB probe payload. */
export const MAX_ICON_BYTES = 300_000;

/** Only these MIME types may reach the WebView as a data: URI (XSS guard). */
export const ALLOWED_ICON_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** Attributes come from whoever minted the token: keep a few, short and plain. */
const MAX_ATTRS = 32;
const MAX_ATTR_TEXT = 200;

/**
 * The glyph payload a reveal transaction carries for the ref at `commit`: the
 * push that follows `gly` in the input that spends that outpoint. That input is
 * the only one read, so the work stays linear in the transaction's size, each
 * item of a batch reveal gets its own payload, and a payload elsewhere in the
 * transaction is not taken for this token's. radiantjs reads every push form,
 * OP_PUSHDATA1 included. Pure and offline — unit-testable.
 */
export function extractRevealPayload(
  rawTxHex: string,
  commit: { txid: string; vout: number },
): Record<string, unknown> | null {
  let tx: { inputs: { prevTxId: Uint8Array; outputIndex: number; script?: { chunks?: { opcodenum: number; buf?: Uint8Array }[] } }[] };
  try {
    tx = new radiantjs.Transaction(rawTxHex);
  } catch {
    return null;
  }
  const input = tx.inputs.find(
    (i) =>
      bytesToHex(i.prevTxId) === commit.txid.toLowerCase() && i.outputIndex === commit.vout,
  );
  const chunks = input?.script?.chunks ?? [];
  const magic = chunks.findIndex(
    (c) => c.opcodenum === 3 && c.buf !== undefined && bytesToHex(c.buf) === "676c79",
  );
  const body = magic >= 0 ? chunks[magic + 1]?.buf : undefined;
  if (!body || body.length === 0 || body.length > MAX_PAYLOAD_BYTES) return null;
  try {
    const decoded = cborDecode(body) as unknown;
    return isGlyphObject(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function isGlyphObject(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    Array.isArray((v as Record<string, unknown>).p)
  );
}

/**
 * Map a raw CBOR payload to display metadata. `main` is inlined ({ t, b })
 * in the payloads observed so far, but the spec also allows
 * main → filename → embed{filename}; both shapes are handled.
 */
export function payloadToMetadata(
  payload: Record<string, unknown>,
): GlyphMetadata {
  const text = (v: unknown, cap = 500): string | undefined =>
    typeof v === "string" && v.length > 0 ? v.slice(0, cap) : undefined;

  const meta: GlyphMetadata = {
    protocols: (payload.p as unknown[])
      .filter((x): x is number => typeof x === "number" && Number.isFinite(x))
      .map((x) => x | 0),
  };
  const name = text(payload.name);
  if (name) meta.name = name;
  const ticker = text(payload.ticker, 16);
  if (ticker) meta.ticker = ticker;
  const description = text(payload.desc, 2000);
  if (description) meta.description = description;
  if (
    typeof payload.attrs === "object" &&
    payload.attrs !== null &&
    !Array.isArray(payload.attrs)
  ) {
    // Big integers decode as BigInt, which JSON cannot store: as text they can
    // be cached and shown. Nested values are dropped.
    const attrs: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(payload.attrs).slice(0, MAX_ATTRS)) {
      const plain = typeof value === "bigint" ? value.toString() : value;
      if (typeof plain === "string") attrs[key.slice(0, 64)] = plain.slice(0, MAX_ATTR_TEXT);
      else if (typeof plain === "boolean" || (typeof plain === "number" && Number.isFinite(plain))) {
        attrs[key.slice(0, 64)] = plain;
      }
    }
    if (Object.keys(attrs).length > 0) meta.attrs = attrs;
  }

  const byteString = (v: unknown): Uint8Array | null =>
    v instanceof Uint8Array && v.length > 0 ? v : null;

  const embed =
    typeof payload.embed === "object" && payload.embed !== null
      ? (payload.embed as Record<string, unknown>)
      : {};
  const candidates: unknown[] = [payload.main];
  if (typeof payload.main === "string") {
    candidates.push(embed[payload.main]);
  }

  for (const c of candidates) {
    if (typeof c !== "object" || c === null) continue;
    const { t: mime, b: body } = c as Record<string, unknown>;
    const bytes = byteString(body);
    if (
      typeof mime === "string" &&
      ALLOWED_ICON_MIME.has(mime) &&
      bytes &&
      bytes.length <= MAX_ICON_BYTES
    ) {
      meta.iconDataUri = `data:${mime};base64,${bytesToBase64(bytes)}`;
      break;
    }
  }
  return meta;
}

/* ------------------------------------------------------ cache ----------- */

const CACHE_PREFIX = "lumen.glyphMeta.v1.";

/**
 * The most the cache may hold, in characters. The extension keeps everything in
 * one store of 10 MB, the vault and the payment record included, and a write
 * that Chrome refuses is not an error this code sees. An entry can be 400,000
 * characters (an icon), and anyone can send a wallet tokens.
 */
export const GLYPH_CACHE_BUDGET = 4_000_000;

function cacheKey(refDisplay: string): string {
  return CACHE_PREFIX + refDisplay.toLowerCase();
}

/** Metadata for IMMUTABLE tokens is permanent; mutable glyphs are re-fetched. */
function isCacheable(meta: GlyphMetadata): boolean {
  return !meta.protocols.includes(5);
}

export function loadCachedMetadata(refDisplay: string): GlyphMetadata | null {
  try {
    const raw = getItem(cacheKey(refDisplay));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GlyphMetadata;
    return typeof parsed === "object" && parsed !== null && "protocols" in parsed
      ? parsed
      : null;
  } catch {
    return null; // private mode / quota / corrupt entry / SSR — all fine
  }
}

export function cacheMetadata(refDisplay: string, meta: GlyphMetadata): void {
  if (!isCacheable(meta)) return;
  // An entry that cannot be serialised is skipped.
  let json: string;
  try {
    json = JSON.stringify(meta);
  } catch {
    return;
  }
  // Past the budget: drop every glyph entry (cheap re-fetch) before this one.
  if (sizeWithPrefix(CACHE_PREFIX) + json.length > GLYPH_CACHE_BUDGET) {
    for (const k of keysWithPrefix(CACHE_PREFIX)) removeItem(k);
  }
  setItem(cacheKey(refDisplay), json);
}

/**
 * Best-effort metadata fetch for one ref: cached → ref.get → tx.get → CBOR.
 * Never throws: a bare mint (no envelope, e.g. probe tx 5eeb0648…) or a dead
 * server yields no name, and the UI falls back to "<Unnamed glyph>" + refDisplay.
 * A real reveal with no usable payload is remembered as such, so it is not read
 * again on every refresh; a failed request or a forged body is not.
 */
export async function fetchGlyphMetadata(
  client: ElectrumClient,
  refDisplay: string,
): Promise<GlyphMetadata | null> {
  const cached = loadCachedMetadata(refDisplay);
  if (cached) return cached;

  const parsed = parseServerRef(refDisplay);
  if (!parsed) return null;

  const locations = (await client
    .request<unknown>("blockchain.ref.get", refGetArg(parsed.txid, parsed.vout))
    .catch(() => null)) as
    | { tx_hash?: unknown; height?: unknown; vout?: unknown }[]
    | null;
  const loc = Array.isArray(locations)
    ? locations.find((l) => typeof l?.tx_hash === "string")
    : null;
  if (!loc) return null;

  const raw = await client
    .request<string>("blockchain.transaction.get", loc.tx_hash, false)
    .catch(() => null);
  if (typeof raw !== "string") return null;
  // The reveal must be the transaction the server named, not one it made up.
  if (!(await verifyTxid(raw, String(loc.tx_hash)))) return null;

  const payload = extractRevealPayload(raw, parsed);
  // No payload (a bare mint) is normal; it is remembered as "no metadata".
  const meta = payload ? payloadToMetadata(payload) : { protocols: [] };
  cacheMetadata(refDisplay, meta);
  return meta;
}

/* ------------------------------------------------------- scanner -------- */

export interface TokenScanOptions {
  onProgress?: (message: string) => void;
  /** Fetch + cache glyph metadata after discovery. Default true. */
  withMetadata?: boolean;
}

/**
 * Discover every Glyph token this wallet owns.
 *
 * Strategy: query the ZEROED-ref NFT and FT scripthash for each USED address,
 * then read each listed output from its own transaction (readTokenOutput): the
 * ref, script and value are the transaction's, never the server's word.
 */
export async function scanTokens(
  client: ElectrumClient,
  addresses: ScannedAddress[],
  options: TokenScanOptions = {},
): Promise<TokenScanResult> {
  const used = addresses.filter((a) => a.used);

  const queries: TokenQuery[] = used.flatMap((entry) => [
    { entry, kind: "nft" as const, hash: tokenScriptHashesFor(entry.key.address)[0].hash },
    { entry, kind: "ft" as const, hash: tokenScriptHashesFor(entry.key.address)[1].hash },
  ]);

  options.onProgress?.(`Querying token indexes (${queries.length} slots)…`);
  const rowsPerQuery = await mapLimit(queries, 4, (q) =>
    client
      .listUnspent(q.hash)
      .then((rows) => rows.map((row) => ({ query: q, row })))
      .catch(() => [] as { query: TokenQuery; row: Utxo }[]),
  );

  const rows = rowsPerQuery.flat();
  if (rows.length > 0) options.onProgress?.(`Checking ${rows.length} token outputs…`);
  const read = await mapLimit(rows, 4, ({ query, row }) => readTokenOutput(client, query, row));
  const utxos: TokenUtxo[] = [];
  read.forEach((output, i) => {
    if (!output) return;
    const { query, row } = rows[i];
    utxos.push({
      txid: row.txid,
      vout: row.vout,
      value: output.value,
      height: row.height,
      script: output.script,
      ref: output.ref,
      refDisplay: output.refDisplay,
      kind: query.kind,
      ownerAddress: query.entry.key.address,
      ownerWif: query.entry.key.wif,
      ownerIndex: query.entry.key.index,
      ownerChange: query.entry.change,
    });
  });

  // Group by ref. The ref is the token's identity — never name or ticker,
  // which are free-form and collide freely.
  const byRef = new Map<string, TokenBalance>();
  for (const u of utxos) {
    let b = byRef.get(u.ref);
    if (!b) {
      b = {
        ref: u.ref,
        refDisplay: u.refDisplay,
        kind: u.kind,
        amount: 0n,
        lockedPhotons: 0n,
        utxos: [],
      };
      byRef.set(u.ref, b);
    }
    b.utxos.push(u);
    b.lockedPhotons += u.value;
    b.amount += u.value;
  }

  const tokens = [...byRef.values()];

  if (options.withMetadata !== false && tokens.length > 0) {
    options.onProgress?.("Fetching glyph metadata…");
    const metas = await mapLimit(tokens, 4, (t) =>
      fetchGlyphMetadata(client, t.refDisplay),
    );
    metas.forEach((meta, i) => {
      if (meta) tokens[i].metadata = meta;
    });
  }

  options.onProgress?.(`Found ${tokens.length} token(s) in ${utxos.length} UTXO(s).`);

  return {
    tokens,
    utxos,
    lockedPhotons: utxos.reduce((sum, u) => sum + u.value, 0n),
  };
}

/* -------------------------------------------------------- sending -------- */

/**
 * The wallet's token-free RXD, from every address, screened for use as fee
 * funding. Token transfers sign each input with its own key (see
 * transferTokenOutputs), so the fee may come from any address. The SDK's
 * `selectRxdFunding` screens again at build time; this pass makes the boundary
 * explicit and gives the fee estimator the same candidate list the senders use.
 */
export function tokenFreeFunding(scan: ScanResult): Utxo[] {
  const owned = scan.utxos.map((u) => ({
    txid: u.txid,
    vout: u.vout,
    value: u.value,
    script: u.script,
    height: u.height,
    refs: u.refs,
  }));
  // A conforming server never surfaces token scripts under the plain P2PKH
  // hash, so `owned` is already token-free — but a server returning them
  // there must never reach the signing step. Screen regardless.
  return filterFundingCandidates(owned);
}

/**
 * Sign and broadcast a token transfer: the token outputs in `spend` go to
 * `outputs`, the fee comes from token-free RXD anywhere in the wallet, and RXD
 * change goes to the next change address. Each input is signed with its own
 * owner's key. The SDK's transferToken/transferFungible sign every input with
 * one key, which gave an invalid transaction as soon as the token, or the
 * fee, sat on a second address.
 */
async function transferTokenOutputs(
  params: TokenSendParams,
  spend: TokenUtxo[],
  outputs: { script: string; value: bigint }[],
): Promise<{ txid: string; hex: string }> {
  const { client, scan, token, network } = params;
  const feeRate = params.feeRate ?? 10_000n;
  // Spending an output that carries another ref would burn that token.
  if (spend.length === 0 || spend.some((u) => u.ref !== token.ref)) {
    throw new Error("Internal error: token outputs do not match the token being sent");
  }
  const funding = tokenFreeFunding(scan);
  if (funding.length === 0) {
    throw new Error("No RXD in this wallet to pay the network fee — receive some RXD first");
  }
  // The same allowance as the SDK's transfer helpers: 148 bytes per token input.
  const selection = selectRxdFunding(funding, 0n, feeRate, {
    baseOutputCount: outputs.length,
    extraInputBytes: BigInt(148 * spend.length),
    withChange: true,
  });
  const fee = selection.inputs.map((selected) => {
    const match = scan.utxos.find(
      (u) => u.txid === selected.txid && u.vout === selected.vout,
    );
    if (!match) {
      throw new Error("Internal error: selected UTXO is not owned by this wallet");
    }
    return match;
  });
  const inputs = [...spend, ...fee];
  const built = buildTx({
    address: scan.nextChange.address,
    // One key per input, in input order.
    wif: inputs.map((u) => u.ownerWif),
    inputs: inputs.map((u) => ({
      txid: u.txid,
      vout: u.vout,
      value: u.value,
      script: u.script,
    })),
    outputs,
    feeRate,
    addChange: true,
    network,
  });
  await params.beforeBroadcast?.(built.txid);
  // A failure is a BroadcastError naming the txid, which may have gone out.
  await broadcastSigned(client, built.hex, built.txid);
  return { txid: built.txid, hex: built.hex };
}

export interface TokenSendParams {
  client: ElectrumClient;
  scan: ScanResult;
  token: TokenBalance;
  to: string;
  feeRate?: bigint;
  network?: NetworkName;
  /** Told the txid once the transfer is signed, just before it is broadcast. */
  beforeBroadcast?: (txid: string) => void | Promise<void>;
}

export interface TokenSendResult {
  txid: string;
  hex: string;
  ref: string;
  /** FT base units actually moved (== amount). NFT: 1n. */
  sent: bigint;
}

/**
 * Send a whole token. For an NFT this moves its single UTXO; for an FT it
 * spends every UTXO into one output (no change output is emitted — the dust
 * trap cannot occur when the output conserves the input exactly).
 *
 * Broadcasts internally, so the caller must re-scan afterwards.
 */
export async function sendWholeToken(
  params: TokenSendParams,
): Promise<TokenSendResult> {
  const { token, to, network } = params;
  // The destination script is built without an address-type check, and the
  // transfer is broadcast here, so a P2SH address would burn the token.
  const destination = checkAddress(to);
  if (!destination.ok) throw new Error(destination.error);
  if (token.utxos.length === 0) throw new Error("Internal error: token has no UTXOs");
  if (token.kind === "nft") {
    const [utxo] = token.utxos;
    const r = await transferTokenOutputs(params, [utxo], [
      { script: nftScript(to, token.ref, network), value: utxo.value },
    ]);
    return { ...r, ref: token.ref, sent: token.amount };
  }
  const total = token.utxos.reduce((sum, u) => sum + u.value, 0n);
  const r = await transferTokenOutputs(params, token.utxos, [
    { script: ftScript(to, token.ref, network), value: total },
  ]);
  return { ...r, ref: token.ref, sent: total };
}

export interface FtSendParams extends TokenSendParams {
  /** Amount in FT base units (== photons). */
  amount: bigint;
}

/**
 * Send part of an FT balance: a positive amount, no more than the balance.
 * Any amount from 1 unit is standard: Radiant has no dust floor and refuses only
 * outputs worth 0 or less (Radiant-Core policy.cpp, IsDust). FT change is emitted whenever the accumulation overshoots, conserving the
 * covenant's sum. Broadcasts internally — re-scan after.
 */
export async function sendFtAmount(
  params: FtSendParams,
): Promise<TokenSendResult> {
  const { token, to, amount, network } = params;
  // Same guard as sendWholeToken: a P2SH destination would burn the token.
  const destination = checkAddress(to);
  if (!destination.ok) throw new Error(destination.error);
  if (amount <= 0n) throw new Error("Amount must be greater than zero");
  if (amount > token.amount) {
    throw new Error(`You hold ${token.amount.toString()} of this token`);
  }
  // Largest outputs first, as the SDK's transferFungible did.
  const sorted = [...token.utxos].sort((a, b) =>
    a.value < b.value ? 1 : a.value > b.value ? -1 : 0,
  );
  const spend: TokenUtxo[] = [];
  let sum = 0n;
  for (const u of sorted) {
    spend.push(u);
    sum += u.value;
    if (sum >= amount) break;
  }
  if (sum < amount) throw new Error(`You hold ${sum.toString()} of this token`);
  const outputs = [{ script: ftScript(to, token.ref, network), value: amount }];
  // Change goes back to the largest output's address, which the token scan
  // already reads.
  if (sum > amount) {
    outputs.push({
      script: ftScript(spend[0].ownerAddress, token.ref, network),
      value: sum - amount,
    });
  }
  const r = await transferTokenOutputs(params, spend, outputs);
  return { ...r, ref: token.ref, sent: amount };
}

/**
 * Approximate network fee for a token send, mirroring the `selectRxdFunding`
 * opts of transferTokenOutputs so the review sheet shows a number close to
 * what the final transaction will pay. Returns null when no estimate is
 * possible (no funding, impossible amount) — the UI treats that as "can't
 * afford" only when the send itself confirms it.
 */
export function estimateTokenSendFee(
  scan: ScanResult,
  token: TokenBalance,
  amount: bigint | null,
  feeRate: bigint,
): bigint | null {
  if (token.utxos.length === 0) return null;
  const funding = tokenFreeFunding(scan);
  if (funding.length === 0) return null;
  try {
    if (token.kind === "nft") {
      // Mirrors sendWholeToken: 1 token output, one token input (~148 vbytes).
      return selectRxdFunding(funding, 0n, feeRate, {
        baseOutputCount: 1,
        extraInputBytes: 148n,
        withChange: true,
      }).fee;
    }
    const amt = amount ?? token.amount;
    if (amt <= 0n || amt > token.amount) return null;
    // Mirror sendFtAmount's accumulation: largest UTXOs first.
    const sorted = [...token.utxos].sort((a, b) =>
      a.value < b.value ? 1 : a.value > b.value ? -1 : 0,
    );
    let spend = 0;
    let sum = 0n;
    for (const u of sorted) {
      sum += u.value;
      spend++;
      if (sum >= amt) break;
    }
    if (sum < amt) return null;
    const outputs = 1 + (sum > amt ? 1 : 0);
    return selectRxdFunding(funding, 0n, feeRate, {
      baseOutputCount: outputs,
      extraInputBytes: BigInt(148 * spend),
      withChange: true,
    }).fee;
  } catch {
    return null;
  }
}
