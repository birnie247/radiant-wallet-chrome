/**
 * Offline unit checks for the PURE Glyph helpers in src/lib/glyphs.ts.
 *
 * Built with vite.glyph-check.config.ts and run on node, mirroring
 * scripts/browser-path-check.ts. Everything here is deterministic: fixtures are
 * reconstructed with the SDK itself (nftScript/ftScript/cbor-x), never from
 * hand-typed hex, so a drifted dependency fails loudly rather than silently
 * agrees with a stale fixture.
 */
import {
  HDWallet,
  ftScript,
  nftScript,
  packRef,
  p2pkhScript,
  radiantjs,
} from "@radiant-core/sdk";
import { encode as cborEncode } from "cbor-x";
import { formatTokenUnits, parseTokenUnits } from "../src/lib/money";
import {
  GLYPH_CACHE_BUDGET,
  cacheMetadata,
  extractRevealPayload,
  fetchGlyphMetadata,
  loadCachedMetadata,
  refGetArg,
  sendFtAmount,
  sendWholeToken,
  tokenScriptHashesFor,
  tokenFreeFunding,
  estimateTokenSendFee,
  payloadToMetadata,
  parseServerRef,
  protocolLabel,
  scanTokens,
  MAX_PAYLOAD_BYTES,
  type TokenBalance,
} from "../src/lib/glyphs";
import * as storage from "../src/lib/storage";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  " + detail : ""}`);
  if (!ok) failures++;
}

const ADDR = "18qiat9Kff5niCcincht6efD8HhFfzL1AJ";
const TXID = "4b4c4d4e4f505152535455565758595a5b5c5d5e5f6061626364656667681234"; // 64 hex, fake but well-formed

// --------------------------------------------------------- parseServerRef -

check("parseServerRef accepts every server spelling", (() => {
  const txidLower = TXID.toLowerCase();
  return (
    parseServerRef(`${txidLower}i3`)?.vout === 3 &&
    parseServerRef(`${txidLower}:3`)?.vout === 3 &&
    parseServerRef(`${txidLower}_3`)?.vout === 3 &&
    parseServerRef(TXID + "i0")?.vout === 0
  );
})());

check("parseServerRef is null for non-ref shapes", (() => {
  return (
    parseServerRef("not-a-ref") === null &&
    parseServerRef(TXID.slice(0, 63) + "i0") === null &&
    parseServerRef(TXID + "i") === null &&
    parseServerRef(TXID.replace(/\d/g, "g") + "i0") === null &&
    parseServerRef("") === null
  );
})());

check("parseServerRef bounds the vout to 10 digits", (() => {
  return (
    parseServerRef(TXID + "i9999999999")?.vout === 9999999999 &&
    parseServerRef(TXID + "i99999999999") === null
  );
})());

// -------------------------------------------------------------- refGetArg -

check("refGetArg serialises vout as 4-byte BIG-endian (pinned by probe)", (() => {
  return (
    refGetArg(TXID, 0) === TXID.toLowerCase() + "00000000" &&
    refGetArg(TXID, 1) === TXID.toLowerCase() + "00000001" &&
    refGetArg(TXID, 16909060) === TXID.toLowerCase() + "01020304"
  );
})());

// ------------------------------------------------------ tokenScriptHashes -

check("tokenScriptHashesFor yields two distinct 64-hex hashes", (() => {
  const hashes = tokenScriptHashesFor(ADDR);
  return (
    hashes.length === 2 &&
    hashes.every((h) => /^[0-9a-f]{64}$/.test(h.hash)) &&
    hashes[0].hash !== hashes[1].hash
  );
})());

check("hashes are pure (identical across calls)", (() => {
  const a = tokenScriptHashesFor(ADDR);
  const b = tokenScriptHashesFor(ADDR);
  return a[0].hash === b[0].hash && a[1].hash === b[1].hash;
})());

// ------------------------------------------------------------- payload ---
const payload: Record<string, unknown> = {
  v: 1,
  p: [2, 5],
  name: "Fabled Longbow",
  desc: "A longbow of some repute.",
  attrs: { rarity: "legendary", shots: 3 },
  main: {
    t: "image/png",
    b: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
  },
};
// ------------------------------------------------------------ metadata ---
check("payloadToMetadata maps name/desc/attrs + raster icon", (() => {
  const meta = payloadToMetadata(payload);
  return (
    meta.name === "Fabled Longbow" &&
    meta.description === "A longbow of some repute." &&
    meta.protocols.join(",") === "2,5" &&
    meta.attrs?.rarity === "legendary" &&
    meta.attrs?.shots === 3 &&
    (meta.iconDataUri ?? "").startsWith("data:image/png;base64,")
  );
})());

check("SVG icons are dropped (WebView XSS guard)", (() => {
  const svg = payloadToMetadata({
    p: [2],
    main: {
      t: "image/svg+xml",
      b: new Uint8Array([0x3c, 0x73, 0x76, 0x67]),
    },
  });
  return svg.iconDataUri === undefined;
})());

check("text/html icons are dropped", (() => {
  const html = payloadToMetadata({
    p: [2],
    main: { t: "text/html", b: new Uint8Array([0x3c, 0x68, 0x31]) },
  });
  return html.iconDataUri === undefined;
})());

check("icons above the 300 KB cap are dropped", (() => {
  const meta = payloadToMetadata({
    p: [2],
    main: { t: "image/png", b: new Uint8Array(300_001) },
  });
  return meta.iconDataUri === undefined;
})());

check("string main resolves through the embed table", (() => {
  const meta = payloadToMetadata({
    p: [2],
    main: "cover",
    embed: {
      cover: { t: "image/jpeg", b: new Uint8Array([1, 2, 3, 4]) },
    },
  });
  return (meta.iconDataUri ?? "").startsWith("data:image/jpeg;base64,");
})());

check("ticker is capped at 16 chars", (() => {
  const meta = payloadToMetadata({ p: [2], ticker: "a".repeat(40) });
  return (meta.ticker?.length ?? 0) <= 16;
})());

check("empty payloads still yield a protocols array", (() => {
  const meta = payloadToMetadata({ p: [] });
  return Array.isArray(meta.protocols) && meta.protocols.length === 0;
})());

// Review Minor: the detail screen called dMint "WAVE name", Burn "Credential",
// Container "Creator" and Encrypted "Tradeable". The ids are Photonic's
// (packages/lib/src/protocols.ts).
check("protocol badges use the Glyph protocol names", (() => {
  const expected: Record<number, string> = {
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
  return Object.entries(expected).every(([id, label]) => protocolLabel(Number(id)) === label);
})());

// ---------------------------------------------------- funding boundary ---
import type { ScanResult } from "../src/lib/wallet";

const packedRef = packRef(TXID, 0);
const nftScriptHex = nftScript(ADDR, packedRef);
const ftScriptHex = ftScript(ADDR, packedRef);
const cleanScript = p2pkhScript(ADDR);

const mkOwned = (
  txidSeed: string,
  script: string,
  refs: { ref: string; type: string }[],
) => ({
  txid: txidSeed.repeat(32),
  vout: 0,
  value: 50_000_000n,
  script,
  height: 100,
  refs,
  ownerAddress: ADDR,
  ownerWif: "L1fixturewifnotused0000000000000000000000000000",
  ownerIndex: 0,
  ownerChange: 0,
});

const scan = {
  addresses: [],
  utxos: [
    mkOwned("aa", cleanScript, []),
    // A token-shaped script sneaking in under the plain P2PKH scan must be
    // dropped by the boundary, not by the SDK's last line of defence alone.
    mkOwned("bb", nftScriptHex, []),
    mkOwned("cc", cleanScript, [{ ref: `${TXID}i1`, type: "single" }]),
    // RXD on another of the wallet's addresses: each input is signed with its
    // own key, so the fee may come from here too.
    { ...mkOwned("dd", cleanScript, []), ownerAddress: ADDR.slice(0, -1) + "K" },
  ],
  confirmed: 0n,
  unconfirmed: 0n,
  total: 0n,
  tokenUtxoCount: 0,
  nextReceive: undefined,
  nextChange: undefined,
} as unknown as ScanResult;

// Generous funding so doubled fee rates still select successfully — the
// dedicated thin-funding scan below covers the budget-exhausted path.
const fatScan = {
  addresses: [],
  utxos: [{ ...mkOwned("ee", cleanScript, []), value: 500_000_000n }],
  confirmed: 0n,
  unconfirmed: 0n,
  total: 0n,
  tokenUtxoCount: 0,
  nextReceive: undefined,
  nextChange: undefined,
} as unknown as ScanResult;

check("tokenFreeFunding keeps token-free RXD from every address, nothing else", (() => {
  const funding = tokenFreeFunding(scan).map((u) => u.txid);
  return (
    funding.length === 2 &&
    funding.includes("aa".repeat(32)) &&
    funding.includes("dd".repeat(32))
  );
})());

// ------------------------------------------------------- fee estimation --
const nftToken = {
  ref: packedRef,
  refDisplay: `${TXID}:0`,
  kind: "nft" as const,
  amount: 1n,
  lockedPhotons: 900_000_000n,
  utxos: [
    {
      txid: "bb".repeat(32),
      vout: 0,
      value: 900_000_000n,
      script: nftScriptHex,
      ref: packedRef,
      refDisplay: `${TXID}:0`,
      kind: "nft" as const,
      ownerAddress: ADDR,
      ownerWif: "L1fixturewifnotused0000000000000000000000000000",
      ownerIndex: 0,
      ownerChange: 0,
    },
  ],
};

const ftToken = {
  ref: packedRef,
  refDisplay: `${TXID}:0`,
  kind: "ft" as const,
  amount: 600n,
  lockedPhotons: 600n,
  utxos: [
    {
      txid: "cc".repeat(32),
      vout: 0,
      value: 600n,
      script: ftScriptHex,
      ref: packedRef,
      refDisplay: `${TXID}:0`,
      kind: "ft" as const,
      ownerAddress: ADDR,
      ownerWif: "L1fixturewifnotused0000000000000000000000000000",
      ownerIndex: 0,
      ownerChange: 0,
    },
  ],
};

const FEE = 50_000n;

check("NFT send fee estimate is positive and fee-rate aware", (() => {
  const a = estimateTokenSendFee(fatScan, nftToken, null, FEE);
  const b = estimateTokenSendFee(fatScan, nftToken, null, FEE * 2n);
  return a !== null && b !== null && a > 0n && b > a;
})());

check("FT partial-send fee estimate covers the change output path", (() => {
  return estimateTokenSendFee(scan, ftToken, 300n, FEE) !== null;
})());

check("FT whole-balance fee estimate is a single (no-change) path", (() => {
  return estimateTokenSendFee(scan, ftToken, 600n, FEE) !== null;
})());

check("fee estimate returns null for an impossible amount", (() => {
  return estimateTokenSendFee(scan, ftToken, 601n, FEE) === null &&
    estimateTokenSendFee(scan, ftToken, 0n, FEE) === null;
})());

check("fee estimate returns null with no fee budget", (() => {
  const brokeScan = { ...scan, utxos: [] } as unknown as ScanResult;
  return (
    estimateTokenSendFee(brokeScan, nftToken, null, FEE) === null &&
    estimateTokenSendFee(brokeScan, ftToken, 300n, FEE) === null
  );
})());

// ------------------------------------------- token amounts (review C2) --
// An FT amount is the photon value of its outputs, so one base unit is one
// photon (Glyph's default of 8 decimals). The send screen used the RXD parser,
// which multiplies by 10^8, so typing 1000 sent 100,000,000,000 units, and
// balances were divided by 10^8 for display.
{
  const parsed = (text: string) => {
    try {
      return String(parseTokenUnits(text));
    } catch (e) {
      return "error: " + (e as Error).message;
    }
  };
  check('"1000" is 1000 base units', parsed("1000") === "1000", parsed("1000"));
  check('" 2500 " is 2500 base units', parsed(" 2500 ") === "2500", parsed(" 2500 "));
  check("a fraction of a base unit is refused", parsed("0.5").startsWith("error"), parsed("0.5"));
  check(
    "separators are refused, never stripped",
    parsed("1,000").startsWith("error") && parsed("1.000").startsWith("error"),
    `${parsed("1,000")} / ${parsed("1.000")}`,
  );
  check("zero is refused", parsed("0").startsWith("error"), parsed("0"));
  check("an empty field is refused", parsed("  ").startsWith("error"), parsed("  "));
  check(
    "a 21,000,000-unit balance shows as 21,000,000",
    formatTokenUnits(21_000_000n) === "21,000,000",
    formatTokenUnits(21_000_000n),
  );
  check(
    "a small balance shows its exact units",
    formatTokenUnits(1_000n) === "1,000",
    formatTokenUnits(1_000n),
  );
}

// ------------------------------- sends from any address (review M6) -----
// The SDK's transfer helpers sign every input with one key, so an FT spread
// over two addresses gave an invalid transaction, and the fee could only come
// from the token's own address. Each input must be signed by the key that
// owns it: its public key belongs to that output's owner, and its signature
// commits to the output's script and value.
{
  const wallet = HDWallet.fromMnemonic(
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    { network: "mainnet" },
  );
  const [k0, k1, k2] = [0, 1, 2].map((i) => wallet.deriveKey(i));
  const destination = wallet.deriveKey(9).address;
  const refTxid = "c6".repeat(32);
  const ref = packRef(refTxid, 0);
  type Key = typeof k0;
  const owned = (key: Key, seed: string, value: bigint, script: string) => ({
    txid: seed.repeat(32),
    vout: 0,
    value,
    script,
    height: 100,
    ownerAddress: key.address,
    ownerWif: key.wif,
    ownerIndex: key.index,
    ownerChange: 0,
  });
  const tokenUtxo = (key: Key, seed: string, value: bigint, kind: "ft" | "nft") => ({
    ...owned(key, seed, value, kind === "ft" ? ftScript(key.address, ref) : nftScript(key.address, ref)),
    ref,
    refDisplay: `${refTxid}:0`,
    kind,
  });
  const ftParts = [tokenUtxo(k0, "c8", 3_000n, "ft"), tokenUtxo(k1, "c9", 2_000n, "ft")];
  const ft: TokenBalance = {
    ref,
    refDisplay: `${refTxid}:0`,
    kind: "ft",
    amount: 5_000n,
    lockedPhotons: 5_000n,
    utxos: ftParts,
  };
  const nftPart = tokenUtxo(k1, "ca", 10_000n, "nft");
  const nft: TokenBalance = { ...ft, kind: "nft", amount: 1n, lockedPhotons: 10_000n, utxos: [nftPart] };
  const scanWith = (key: Key, seed: string) =>
    ({
      addresses: [],
      utxos: [owned(key, seed, 100_000_000n, p2pkhScript(key.address))],
      confirmed: 100_000_000n,
      unconfirmed: 0n,
      total: 100_000_000n,
      tokenUtxoCount: 0,
      nextReceive: wallet.deriveKey(3),
      nextChange: wallet.deriveKey(0, 1),
    }) as unknown as ScanResult;
  const feeElsewhere = scanWith(k2, "c7"); // RXD only on a third address
  const feeAtToken = scanWith(k0, "cb"); // RXD on the FT's first address

  const prevouts = new Map(
    [...ftParts, nftPart, ...feeElsewhere.utxos, ...feeAtToken.utxos].map((u) => [
      `${u.txid}:${u.vout}`,
      u,
    ]),
  );
  const I = radiantjs.Script.Interpreter;
  const flags =
    I.SCRIPT_VERIFY_STRICTENC | I.SCRIPT_VERIFY_DERSIG | I.SCRIPT_VERIFY_LOW_S |
    I.SCRIPT_VERIFY_NULLFAIL | I.SCRIPT_ENABLE_SIGHASH_FORKID;
  /** Every input signed by its owner, for the given value of input `skew`. */
  const signedByOwners = (hex: string, skew = -1) => {
    const tx = new radiantjs.Transaction(hex);
    return tx.inputs.every((input: any, n: number) => {
      const prev = prevouts.get(`${input.prevTxId.toString("hex")}:${input.outputIndex}`);
      const [sigChunk, keyChunk] = input.script.chunks;
      if (!prev || !sigChunk?.buf || !keyChunk?.buf) return false;
      const pubkey = new radiantjs.PublicKey(keyChunk.buf);
      if (pubkey.toAddress().toString() !== prev.ownerAddress) return false;
      const value = prev.value + (n === skew ? 1n : 0n);
      return tx.verifySignature(
        radiantjs.crypto.Signature.fromTxFormat(sigChunk.buf),
        pubkey,
        n,
        radiantjs.Script.fromHex(prev.script),
        new radiantjs.crypto.BN(value.toString()),
        flags,
      );
    });
  };
  const broadcasts: string[] = [];
  const client = {
    broadcastTx: async (hex: string) => {
      broadcasts.push(hex);
      return new radiantjs.Transaction(hex).id;
    },
  } as never;
  const outcome = async (send: () => Promise<{ hex: string }>) => {
    try {
      const { hex } = await send();
      return signedByOwners(hex) ? "valid" : "an input is not signed by its owner";
    } catch (e) {
      return (e as Error).message.slice(0, 90);
    }
  };

  const ftFromTwo = await outcome(() =>
    sendFtAmount({ client, scan: feeElsewhere, token: ft, to: destination, amount: 4_000n }),
  );
  check("an FT on two addresses sends with the fee from a third", ftFromTwo === "valid", ftFromTwo);
  const ftFeeAtToken = await outcome(() =>
    sendFtAmount({ client, scan: feeAtToken, token: ft, to: destination, amount: 4_000n }),
  );
  check(
    "an FT on two addresses signs each input with its owner's key",
    ftFeeAtToken === "valid",
    ftFeeAtToken,
  );
  const nftNoRxd = await outcome(() =>
    sendWholeToken({ client, scan: feeElsewhere, token: nft, to: destination }),
  );
  check("an NFT on an address with no RXD sends, fee from elsewhere", nftNoRxd === "valid", nftNoRxd);

  const last = broadcasts.at(-1);
  check(
    "the signature check rejects a wrong input value (it can fail)",
    !!last && signedByOwners(last) && !signedByOwners(last, 0),
  );
  const ftTx = broadcasts[0] ? new radiantjs.Transaction(broadcasts[0]) : null;
  const ftOutputs = (ftTx?.outputs ?? [])
    .map((o: any) => ({ script: o.script.toHex(), value: BigInt(o.satoshis) }))
    .filter((o: { script: string }) => o.script.includes(ref));
  check(
    "the FT goes to the recipient and the change to its own first address",
    ftOutputs.length === 2 &&
      ftOutputs[0].script === ftScript(destination, ref) &&
      ftOutputs[0].value === 4_000n &&
      ftOutputs[1].script === ftScript(k0.address, ref) &&
      ftOutputs[1].value === 1_000n,
    ftOutputs.map((o: { value: bigint }) => o.value).join(" + "),
  );

  // Review Minor: sends under 1,000 units were refused for a dust rule Radiant
  // does not have; the node refuses only outputs worth 0 or less.
  const oneUnit = await outcome(() =>
    sendFtAmount({ client, scan: feeElsewhere, token: ft, to: destination, amount: 1n }),
  );
  check("an FT send of one base unit is built", oneUnit === "valid", oneUnit);

  // Review Minor: a transfer whose broadcast failed may have gone out, and the
  // screen must know which transaction to ask the server about.
  const lostClient = {
    broadcastTx: async () => {
      throw new Error("request timed out");
    },
  } as never;
  let lost: (Error & { txid?: string }) | undefined;
  try {
    await sendWholeToken({ client: lostClient, scan: feeElsewhere, token: nft, to: destination });
  } catch (e) {
    lost = e as Error & { txid?: string };
  }
  check(
    "a token transfer that may have gone out names its transaction",
    /^[0-9a-f]{64}$/.test(lost?.txid ?? ""),
    lost?.message,
  );
}

// ------------------------------- token discovery (review Minor) ---------
// Tokens are listed under a script hash with the refs zeroed, so rebuilding
// the script with the ref the server named passed whatever that ref was: a
// lying server could invent tokens. The ref and value come from the output in
// the funding transaction, whose bytes must hash to its txid.
{
  const wallet = HDWallet.fromMnemonic(
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    { network: "mainnet" },
  );
  const key = wallet.deriveKey(0);
  const nftHash = tokenScriptHashesFor(key.address)[0].hash;
  const realRefTxid = "a7".repeat(32);
  const funding = (script: string, value: number) => {
    const tx = new radiantjs.Transaction();
    tx.uncheckedAddInput(
      new radiantjs.Transaction.Input({ prevTxId: "12".repeat(32), outputIndex: 0, script: radiantjs.Script.empty() }),
    );
    tx.addOutput(new radiantjs.Transaction.Output({ script: radiantjs.Script.fromHex(script), satoshis: value }));
    return { hex: tx.uncheckedSerialize() as string, txid: tx.id as string };
  };
  const nftTx = funding(nftScript(key.address, packRef(realRefTxid, 0)), 777);
  const plainTx = funding(p2pkhScript(key.address), 777);
  const server = (txs: { hex: string; txid: string }[], refs: { ref: string; type: string }[], value = 777n) =>
    ({
      listUnspent: async (hash: string) =>
        hash === nftHash ? txs.map((t) => ({ txid: t.txid, vout: 0, value, height: 5, refs })) : [],
      request: async (method: string, txid: string) => {
        const tx = txs.find((t) => t.txid === txid);
        if (method === "blockchain.transaction.get" && tx) return tx.hex;
        throw new Error(`not served: ${method}`);
      },
    }) as never;
  const addresses = [{ key, used: true, change: 0 }];
  const invented = [{ ref: `${"b8".repeat(32)}i0`, type: "single" }];

  const named = await scanTokens(server([nftTx], invented), addresses, { withMetadata: false });
  check(
    "a token's ref comes from its own transaction, not the server's word",
    named.tokens.length === 1 && named.tokens[0].refDisplay === `${realRefTxid}:0`,
    named.tokens.map((t) => t.refDisplay).join(", "),
  );
  const notToken = await scanTokens(server([plainTx], invented), addresses, { withMetadata: false });
  check("an output that holds no token of ours is not listed", notToken.tokens.length === 0);
  const theirsTx = funding(nftScript(wallet.deriveKey(7).address, packRef(realRefTxid, 0)), 777);
  const theirs = await scanTokens(server([theirsTx], invented), addresses, { withMetadata: false });
  check("a token on another address is not listed as ours", theirs.tokens.length === 0);
  const inflated = await scanTokens(server([nftTx], invented, 9_999_999n), addresses, { withMetadata: false });
  check(
    "the value is the transaction's, not the server's",
    inflated.tokens.length === 1 && inflated.tokens[0].lockedPhotons === 777n,
    String(inflated.tokens[0]?.lockedPhotons),
  );
  // A body naming another ref, served for a txid not read before (a verified
  // output is remembered, by design).
  const lie = funding(nftScript(key.address, packRef("c3".repeat(32), 0)), 777);
  const unseen = funding(nftScript(key.address, packRef(realRefTxid, 0)), 778);
  const forged = { hex: lie.hex, txid: unseen.txid };
  const forgedBody = await scanTokens(server([forged], invented), addresses, { withMetadata: false });
  check("a transaction body that does not hash to its txid is refused", forgedBody.tokens.length === 0);
}

// ------------------------------ reveal payloads (review T2, T3, T4) -----
{
  /** A reveal: each input spends `commit` and may push `gly` and a payload. */
  const reveal = (
    inputs: { commit: { txid: string; vout: number }; payload?: Record<string, unknown> }[],
  ) => {
    const tx = new radiantjs.Transaction();
    for (const { commit, payload } of inputs) {
      // A signature and a public key stand in for the P2PKH unlock.
      const script = radiantjs.Script.empty().add(Buffer.alloc(72, 1)).add(Buffer.alloc(33, 2));
      if (payload) script.add(Buffer.from("gly")).add(Buffer.from(cborEncode(payload)));
      // Unchecked: only the serialised transaction matters here, not the
      // value of the output it spends.
      tx.uncheckedAddInput(
        new radiantjs.Transaction.Input({ prevTxId: commit.txid, outputIndex: commit.vout, script }),
      );
    }
    tx.addOutput(
      new radiantjs.Transaction.Output({
        script: radiantjs.Script.fromHex(p2pkhScript(ADDR)),
        satoshis: 1,
      }),
    );
    return { hex: tx.uncheckedSerialize() as string, txid: tx.id as string };
  };
  const commit = (seed: string) => ({ txid: seed.repeat(32), vout: 0 });
  const [c1, c2, c3, c4] = ["d1", "d2", "d3", "d4"].map(commit);

  // Payloads of 76 to 255 bytes go out with OP_PUSHDATA1, as the SDK's own
  // encodeGlyph does, and were never read (T3).
  const medium = { v: 2, p: [2], name: "Xetch #117", desc: "y".repeat(60) };
  const mediumBytes = cborEncode(medium).length;
  check(
    "a payload pushed with OP_PUSHDATA1 is read",
    mediumBytes > 75 &&
      mediumBytes < 256 &&
      extractRevealPayload(reveal([{ commit: c1, payload: medium }]).hex, c1)?.name === "Xetch #117",
    `${mediumBytes} bytes`,
  );

  // A batch reveal carries one payload per input, and every item showed the
  // first item's (T4). Each ref reads the input that spends its commit.
  const batch = reveal([
    { commit: c1, payload: { v: 2, p: [2], name: "Item 1" } },
    { commit: c2, payload: { v: 2, p: [2], name: "Item 2" } },
  ]).hex;
  check(
    "a batch reveal gives each ref its own item",
    extractRevealPayload(batch, c1)?.name === "Item 1" &&
      extractRevealPayload(batch, c2)?.name === "Item 2",
    `${String(extractRevealPayload(batch, c1)?.name)} / ${String(extractRevealPayload(batch, c2)?.name)}`,
  );
  const decoy = reveal([{ commit: c1, payload: { v: 2, p: [2], name: "Decoy" } }, { commit: c2 }]).hex;
  check("a payload on another input is not this token's", extractRevealPayload(decoy, c2) === null);

  const full = extractRevealPayload(reveal([{ commit: c1, payload }]).hex, c1);
  check(
    "a real-shaped envelope decodes",
    full?.name === "Fabled Longbow" && (full?.p as number[] | undefined)?.join(",") === "2,5",
  );
  check(
    "an input without a gly envelope gives nothing",
    extractRevealPayload(reveal([{ commit: c1 }]).hex, c1) === null,
  );
  const huge = { p: [2], name: "big", blob: new Uint8Array(MAX_PAYLOAD_BYTES + 1) };
  check(
    "a payload over the size cap is refused before CBOR",
    extractRevealPayload(reveal([{ commit: c1, payload: huge }]).hex, c1) === null,
  );
  const whole = reveal([{ commit: c1, payload: medium }]).hex;
  check(
    "a truncated transaction gives nothing",
    extractRevealPayload(whole.slice(0, whole.length - 40), c1) === null,
  );

  // A uint64 attribute decodes as a BigInt, which JSON cannot store, and the
  // failed cache write wiped every cached entry (T2).
  const big = payloadToMetadata({
    p: [2],
    attrs: { supply: 18446744073709551615n, nested: { a: 1 }, note: "z".repeat(500) },
  });
  check(
    "a big integer attribute becomes text",
    big.attrs?.supply === "18446744073709551615",
    String(big.attrs?.supply),
  );
  check(
    "attributes are kept short and plain",
    big.attrs?.nested === undefined && String(big.attrs?.note).length <= 200,
  );
  // The cache is kept through storage.ts here; it starts empty.
  storage.__resetForTests();
  const kept = [0, 1, 2, 3, 4].map((i) => `${"e0".repeat(32)}:${i}`);
  kept.forEach((ref, i) => cacheMetadata(ref, { protocols: [2], name: `kept ${i}` }));
  cacheMetadata(`${"e1".repeat(32)}:0`, { protocols: [2], attrs: { supply: 1n } });
  check(
    "an entry that cannot be stored does not wipe the others",
    kept.every((ref, i) => loadCachedMetadata(ref)?.name === `kept ${i}`),
    `${kept.filter((ref) => loadCachedMetadata(ref)).length} of 5 kept`,
  );

  // Failed lookups were not cached, so a hostile token was read again on every
  // unlock, push and poll (T2).
  const bare = reveal([{ commit: c3 }]);
  let requests = 0;
  const server = (served: { hex: string; txid: string }) =>
    ({
      request: async (method: string) => {
        requests++;
        if (method === "blockchain.ref.get") return [{ tx_hash: served.txid, height: 1 }];
        if (method === "blockchain.transaction.get") return served.hex;
        throw new Error("unexpected " + method);
      },
    }) as never;
  await fetchGlyphMetadata(server(bare), `${c3.txid}:0`);
  const firstTime = requests;
  await fetchGlyphMetadata(server(bare), `${c3.txid}:0`);
  check(
    "a reveal without metadata is read once, then remembered",
    firstTime === 2 && requests === 2,
    `${requests} requests`,
  );

  // The reveal body must be the transaction the server named.
  const named = reveal([{ commit: c4, payload: { v: 2, p: [2], name: "Real" } }]);
  const lying = {
    request: async (method: string) =>
      method === "blockchain.ref.get" ? [{ tx_hash: "f0".repeat(32), height: 1 }] : named.hex,
  } as never;
  check(
    "a reveal body that does not hash to its txid is refused",
    (await fetchGlyphMetadata(lying, `${c4.txid}:0`)) === null,
  );
}

// The extension keeps everything in one store of 10 MB, and a write Chrome
// refuses is not an error the cache sees. So the cache keeps itself within a
// budget: past it, every entry goes (each is one cheap re-fetch) before the new one.
{
  storage.__resetForTests();
  const big = "x".repeat(400_000);
  const refs = Array.from({ length: 12 }, (_, i) => `${i.toString(16).padStart(2, "0").repeat(32)}:0`);
  for (const ref of refs) cacheMetadata(ref, { protocols: [2], name: big });
  const held = storage
    .keysWithPrefix("lumen.glyphMeta.v1.")
    .reduce((sum, key) => sum + key.length + (storage.getItem(key)?.length ?? 0), 0);
  check("the metadata cache keeps within its budget", held <= GLYPH_CACHE_BUDGET, `${held} of ${GLYPH_CACHE_BUDGET}`);
  check("and the entry just cached is there", loadCachedMetadata(refs[11])?.name === big);
  storage.__resetForTests();
}

// ----------------------------------------------------------------------- //
console.log(
  failures === 0
    ? "\nAll glyph-helper checks passed -> exit 0"
    : `\n${failures} check(s) FAILED -> exit 1`,
);
process.exit(failures === 0 ? 0 : 1);
