/**
 * Runtime check of the BROWSER code path.
 *
 * This is built with the same vite.config.ts (so the crypto/assert/ws shims and
 * the `process.browser` define all apply), then executed. If radiantjs silently
 * fell back to a broken hasher or a non-CSPRNG, the derived address or the
 * serialised transaction would differ / throw.
 *
 * Expected address for the standard BIP39 test vector at m/44'/512'/0'/0/0:
 *   18qiat9Kff5niCcincht6efD8HhFfzL1AJ
 */
import {
  HDWallet,
  ftScript,
  nftScript,
  p2pkhScript,
  packRef,
  radiantjs,
  rxdToPhotons,
} from "@radiant-core/sdk";
import type { ElectrumClient } from "@radiant-core/sdk";
import {
  FEE_TIERS,
  broadcast,
  buildPayment,
  checkAddress,
  connect,
  describePayment,
  maxSendable,
  crossCheckTip,
  detectCoinType,
  scanWallet,
  walletFor,
  MAX_TIP_DRIFT,
} from "../src/lib/wallet";
import { formatRxd, parseRxd } from "../src/lib/money";
import { RECORD_PREFIX, paymentRecordStore } from "../src/lib/paymentRecordStore";
import * as storage from "../src/lib/storage";
import { earlierPaymentSent, forgetUnsettled, markUnsettled } from "../src/lib/unsettled";
import type { ScanResult } from "../src/lib/wallet";
import {
  sendFtAmount,
  sendWholeToken,
  tokenScriptHashesFor,
  type TokenBalance,
} from "../src/lib/glyphs";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  " + detail : ""}`);
  if (!ok) failures++;
}

/**
 * chrome.storage.local over `store`, for the checks that must see what Chrome
 * holds, or have it refuse. As in Chrome, a call is answered later, never within
 * the call, and every change is announced to the page.
 */
function chromeStorageOver(store: Map<string, string>) {
  type Changes = Record<string, { newValue?: string }>;
  const listeners: ((changes: Changes, area: string) => void)[] = [];
  const change = async (changes: Changes) => {
    await null;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (newValue === undefined) store.delete(key);
      else store.set(key, newValue);
    }
    for (const listener of listeners) listener(changes, "local");
  };
  const local = {
    get: async () => Object.fromEntries(store),
    set: (items: Record<string, string>) =>
      change(Object.fromEntries(Object.entries(items).map(([key, newValue]) => [key, { newValue }]))),
    remove: (key: string) => change({ [key]: {} }),
    clear: () => change(Object.fromEntries([...store.keys()].map((key) => [key, {}]))),
  };
  const onChanged = { addListener: (listener: (typeof listeners)[number]) => void listeners.push(listener) };
  return { storage: { local, onChanged } };
}

/** The popup opening on `chrome`: the storage module reads what it holds. */
async function openOn(chrome: unknown): Promise<void> {
  (globalThis as unknown as { chrome?: unknown }).chrome = chrome;
  storage.__resetForTests();
  await storage.hydrate();
}

// 1. Deterministic derivation through the browser hasher.
const wallet = HDWallet.fromMnemonic(MNEMONIC, { network: "mainnet" });
const k0 = wallet.deriveKey(0);
check("derivation path", k0.path === "m/44'/512'/0'/0/0", k0.path);
check(
  "known test-vector address",
  k0.address === "18qiat9Kff5niCcincht6efD8HhFfzL1AJ",
  k0.address,
);

// 1b. The v1 ("legacy") seed path: same phrase, coin type 0. Restore now
//     detects this automatically and Settings can switch it, so a regression
//     here means an old wallet shows an empty balance with no way to fix it.
check(
  "default coin type is Radiant's 512",
  wallet.coinType === 512,
  String(wallet.coinType),
);
const legacy = HDWallet.fromMnemonic(MNEMONIC, { network: "mainnet", coinType: 0 });
const l0 = legacy.deriveKey(0);
check("pre-512 seed derives at m/44'/0'/0'/0/0", l0.path === "m/44'/0'/0'/0/0", l0.path);
check(
  "v1 and v2 addresses are different for the same phrase",
  l0.address !== k0.address,
  l0.address,
);
// This is the published address for the BIP39 test vector at m/44'/0'/0'/0/0,
// so it checks the derivation against an outside reference and not just against
// our own output.
check(
  "v1 address matches the known m/44'/0' vector",
  l0.address === "1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA",
  l0.address,
);
check(
  "v1 address is still a valid mainnet P2PKH",
  /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(l0.address) &&
    p2pkhScript(l0.address).startsWith("76a914"),
  l0.address,
);

// 1c. Coin-type auto-detection (restore) — the "my funds are gone" bug.
//     A phrase carries no marker saying which BIP44 set it belongs to, so the
//     only way to tell an old wallet from a new one is to ask the chain. The
//     change-chain cases matter: a wallet that has only ever SENT keeps its
//     remaining funds on …/1/i, so probing the receive chain alone would call a
//     funded seed empty.
{
  const legacyAddrs = [0, 1].flatMap((change) =>
    legacy.deriveRange(0, 20, change).map((k) => k.address),
  );
  const currentAddrs = [0, 1].flatMap((change) =>
    wallet.deriveRange(0, 20, change).map((k) => k.address),
  );

  const clientFor = (withHistory: Iterable<string>) => {
    const has = new Set(withHistory);
    return {
      getHistory: async (address: string) =>
        has.has(address) ? [{ tx_hash: "aa".repeat(32), height: 1 }] : [],
    } as never;
  };

  const legacyGuess = await detectCoinType(
    clientFor([legacyAddrs[0]]),
    MNEMONIC,
    "mainnet",
  );
  check(
    "detects a pre-512 seed from its receive chain",
    legacyGuess.coinType === 0 && !legacyGuess.inconclusive,
    JSON.stringify(legacyGuess.hits),
  );

  // legacyAddrs[20] is m/44'/0'/0'/1/0 — the CHANGE chain, index 0.
  const changeOnly = await detectCoinType(
    clientFor([legacyAddrs[20]]),
    MNEMONIC,
    "mainnet",
  );
  check(
    "detects a pre-512 seed funded only on its change chain",
    changeOnly.coinType === 0,
    JSON.stringify(changeOnly.hits),
  );

  const currentGuess = await detectCoinType(
    clientFor([currentAddrs[0], currentAddrs[25]]),
    MNEMONIC,
    "mainnet",
  );
  check(
    "keeps the current set when it holds the activity",
    currentGuess.coinType === 512,
    JSON.stringify(currentGuess.hits),
  );

  const empty = await detectCoinType(clientFor([]), MNEMONIC, "mainnet");
  check(
    "a fresh phrase stays on the current coin type",
    empty.coinType === 512 && !empty.inconclusive,
    JSON.stringify(empty.hits),
  );

  const offline = await detectCoinType(
    {
      getHistory: async () => {
        throw new Error("offline");
      },
    } as never,
    MNEMONIC,
    "mainnet",
  );
  check(
    "an unreachable server is inconclusive, never 'empty'",
    offline.inconclusive === true && offline.coinType === 512,
  );

  // Bounded work, and BOTH chains of BOTH sets: 4 × DETECT_ADDRESSES lookups.
  const probed: string[] = [];
  await detectCoinType(
    {
      getHistory: async (address: string) => {
        probed.push(address);
        return [];
      },
    } as never,
    MNEMONIC,
    "mainnet",
  );
  const sawAll = [0, 1].every(
    (change) =>
      probed.includes(wallet.deriveKey(0, change).address) &&
      probed.includes(legacy.deriveKey(0, change).address),
  );
  check(
    "probes the change chain of both sets, 80 lookups",
    probed.length === 80 && sawAll,
    `${probed.length} address(es)`,
  );

  // Review Minor: a probe where only some requests were answered reported "no
  // activity", and nothing bounded how long it could take.
  let calls = 0;
  const flaky = await detectCoinType(
    {
      getHistory: async () => {
        calls++;
        if (calls % 2) throw new Error("dropped");
        return [];
      },
    } as never,
    MNEMONIC,
    "mainnet",
  );
  check("a probe with unanswered requests is inconclusive", flaky.inconclusive);
  const startedProbe = Date.now();
  const stalled = await detectCoinType(
    { getHistory: () => new Promise(() => undefined) } as never,
    MNEMONIC,
    "mainnet",
    { timeoutMs: 300 },
  );
  check(
    "a probe that does not finish in time is inconclusive",
    stalled.inconclusive && Date.now() - startedProbe < 3_000,
    `${Date.now() - startedProbe}ms`,
  );
}

// 1d. A BIP39 passphrase and an account other than 0 (review Minor: restore
//     ignored both, so wallets made with them looked empty).
{
  const base = { mnemonic: MNEMONIC, network: "mainnet" as const, server: "", label: "", createdAt: 1 };
  const plain = walletFor(base).deriveKey(0).address;
  check("no BIP39 passphrase or account: the wallet as before", plain === "18qiat9Kff5niCcincht6efD8HhFfzL1AJ", plain);
  const extended = walletFor({ ...base, bip39Passphrase: "TREZOR" }).deriveKey(0).address;
  check(
    "a BIP39 passphrase derives its own wallet",
    extended !== plain &&
      extended === HDWallet.fromMnemonic(MNEMONIC, { network: "mainnet", passphrase: "TREZOR" }).deriveKey(0).address,
    extended,
  );
  const second = walletFor({ ...base, account: 1 }).deriveKey(0);
  check("account 1 derives under m/44'/512'/1'", second.path.startsWith("m/44'/512'/1'") && second.address !== plain, second.path);
  const asked: string[] = [];
  await detectCoinType(
    {
      getHistory: async (address: string) => {
        asked.push(address);
        return [];
      },
    } as never,
    MNEMONIC,
    "mainnet",
    { bip39Passphrase: "TREZOR" },
  );
  check("the restore probe asks about that wallet's addresses", asked.includes(extended) && !asked.includes(plain));
}

// 2. CSPRNG (Web Crypto path) — must produce a fresh 12-word mnemonic.
const generated = HDWallet.generateMnemonic();
check("generateMnemonic → 12 words", generated.split(" ").length === 12);
check("generated mnemonic is different", generated !== MNEMONIC);
const restored = HDWallet.fromMnemonic(generated, { network: "mainnet" });
const restoredAddr = restored.deriveKey(0).address;
// Mainnet P2PKH addresses are base58 "1..." and 26–35 chars (33 or 34 typical).
check(
  "generated mnemonic restores to a valid address",
  /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(restoredAddr) &&
    p2pkhScript(restoredAddr).startsWith("76a914"),
  restoredAddr,
);

// 3. Money helpers (no float drift).
check("1 RXD = 1e8 photons", rxdToPhotons("1") === 100_000_000n);
check("parse/format round-trip", formatRxd(parseRxd("12.3456789"), 8) === "12.3456789");
check("formatRxd trims zeros", formatRxd(parseRxd("1.50000000")) === "1.5");
let rejected = false;
try {
  parseRxd("1.123456789");
} catch {
  rejected = true;
}
check("rejects >8 decimals", rejected);

// 3b. Comma-decimal keyboards type "," for the decimal key (review M1). The
//     parser used to drop every comma as a thousands separator, so "0,5" sent
//     5 RXD. Reading a lone comma as the decimal point can only ever give the
//     smaller of the two readings.
{
  const parsed = (text: string) => {
    try {
      return String(parseRxd(text));
    } catch (e) {
      return "error: " + (e as Error).message;
    }
  };
  check('"0,5" is 0.5 RXD', parsed("0,5") === "50000000", parsed("0,5"));
  check('"1,25" is 1.25 RXD', parsed("1,25") === "125000000", parsed("1,25"));
  check('"1,000" is 1 RXD, never 1000', parsed("1,000") === "100000000", parsed("1,000"));
  check(
    "thousands separators are refused",
    parsed("1,000,000").startsWith("error"),
    parsed("1,000,000"),
  );
  check(
    "a comma and a dot together are refused",
    parsed("1,000.5").startsWith("error"),
    parsed("1,000.5"),
  );
}

// 4. Sign a transaction end-to-end (this exercises BufferWriter + assert).
const scan: ScanResult = {
  addresses: [{ key: k0, used: true, change: 0 }],
  utxos: [
    {
      txid: "a1".repeat(32),
      vout: 0,
      value: rxdToPhotons("1"),
      script: p2pkhScript(k0.address),
      height: 400_000,
      ownerAddress: k0.address,
      ownerWif: k0.wif,
      ownerIndex: 0,
      ownerChange: 0,
    },
  ],
  confirmed: rxdToPhotons("1"),
  unconfirmed: 0n,
  total: rxdToPhotons("1"),
  tokenUtxoCount: 0,
  nextReceive: k0,
  nextChange: wallet.deriveKey(0, 1),
};

const plan = buildPayment({
  scan,
  to: wallet.deriveKey(5).address,
  amount: rxdToPhotons("0.25"),
  network: "mainnet",
});
check("txid is 64 hex chars", /^[0-9a-f]{64}$/.test(plan.txid), plan.txid);
// 245-byte tx at the 10,000 photons/byte floor ≈ 2.45M photons (0.0245 RXD).
check(
  "fee is positive and proportionate",
  plan.fee > 0n && plan.fee < rxdToPhotons("0.1"),
  `${plan.fee} photons`,
);
check(
  "fee covers the byte size at the requested rate",
  plan.fee >= BigInt(Math.ceil(plan.hex.length / 2)) * 10_000n,
  `${plan.hex.length / 2} bytes`,
);

const tx = new radiantjs.Transaction(plan.hex);
check("re-decodes to 1 input / 2 outputs", tx.inputs.length === 1 && tx.outputs.length === 2);
const sigHex = tx.inputs[0].script.chunks[0]?.buf
  ? Buffer.from(tx.inputs[0].script.chunks[0].buf).toString("hex")
  : "";
check("sighash byte is 0x41 (ALL|FORKID)", sigHex.slice(-2) === "41", "0x" + sigHex.slice(-2));
const pubHex = tx.inputs[0].script.chunks[1]?.buf
  ? Buffer.from(tx.inputs[0].script.chunks[1].buf).toString("hex")
  : "";
check("signing pubkey is ours", pubHex === k0.publicKey);

// 4b. Destinations are mainnet P2PKH only (review C1).
//     The SDK's p2pkhScript ignores the address type, so a `3…` (P2SH) address
//     came back as a P2PKH script on the script hash. No key matches that hash,
//     so the payment burned. Bitcoin uses the same prefixes, so a Bitcoin `3…`
//     address pasted by mistake took this path, for RXD and for tokens.
{
  // Version bytes checked independently with Base58Check.decode.
  const P2SH = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy"; // 0x05: mainnet P2SH
  const TESTNET_P2PKH = "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn"; // 0x6f
  const TESTNET_P2SH = "2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc"; // 0xc4
  const errorOf = (address: string) => {
    const result = checkAddress(address);
    return result.ok ? "" : result.error;
  };
  const badChecksum = k0.address.slice(0, -1) + (k0.address.endsWith("J") ? "K" : "J");

  check("a mainnet P2PKH destination is accepted", checkAddress(k0.address).ok);
  check(
    "a P2SH (3…) destination is refused",
    errorOf(P2SH).includes("P2PKH only"),
    errorOf(P2SH) || "accepted",
  );
  check(
    "a testnet P2PKH destination is refused",
    errorOf(TESTNET_P2PKH).includes("testnet"),
    errorOf(TESTNET_P2PKH) || "accepted",
  );
  check(
    "a testnet P2SH destination is refused",
    errorOf(TESTNET_P2SH) !== "",
    errorOf(TESTNET_P2SH) || "accepted",
  );
  check(
    "a bad checksum is refused",
    errorOf(badChecksum).includes("checksum"),
    errorOf(badChecksum) || "accepted",
  );

  let paymentError = "";
  try {
    buildPayment({ scan, to: P2SH, amount: rxdToPhotons("0.25"), network: "mainnet" });
  } catch (e) {
    paymentError = (e as Error).message;
  }
  check(
    "buildPayment refuses a P2SH destination",
    paymentError.includes("P2PKH only"),
    paymentError || "built a payment",
  );

  // Token sends broadcast inside the SDK, so they must refuse before that.
  const broadcasts: string[] = [];
  const client = {
    broadcastTx: async (hex: string) => {
      broadcasts.push(hex);
      return "00".repeat(32);
    },
  } as never;
  const tokenTxid = "c3".repeat(32);
  const ref = packRef(tokenTxid, 0);
  const owner = {
    ref,
    refDisplay: `${tokenTxid}:0`,
    ownerAddress: k0.address,
    ownerWif: k0.wif,
    ownerIndex: 0,
    ownerChange: 0,
  };
  const nft: TokenBalance = {
    ref,
    refDisplay: owner.refDisplay,
    kind: "nft",
    amount: 1n,
    lockedPhotons: 10_000n,
    utxos: [
      {
        ...owner,
        txid: "c4".repeat(32),
        vout: 0,
        value: 10_000n,
        script: nftScript(k0.address, ref),
        kind: "nft",
      },
    ],
  };
  const ft: TokenBalance = {
    ref,
    refDisplay: owner.refDisplay,
    kind: "ft",
    amount: 5_000n,
    lockedPhotons: 5_000n,
    utxos: [
      {
        ...owner,
        txid: "c5".repeat(32),
        vout: 0,
        value: 5_000n,
        script: ftScript(k0.address, ref),
        kind: "ft",
      },
    ],
  };
  const refusal = async (send: () => Promise<unknown>) => {
    try {
      await send();
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  const nftError = await refusal(() =>
    sendWholeToken({ client, scan, token: nft, to: P2SH }),
  );
  const ftError = await refusal(() =>
    sendFtAmount({ client, scan, token: ft, to: P2SH, amount: 2_000n }),
  );
  check("an NFT send to a P2SH address is refused", nftError.includes("P2PKH only"), nftError || "sent");
  check("an FT send to a P2SH address is refused", ftError.includes("P2PKH only"), ftError || "sent");
  check(
    "nothing was broadcast to the P2SH address",
    broadcasts.length === 0,
    `${broadcasts.length} broadcast(s)`,
  );
}

// 4c. Every fee tier the send screens offer must build (review M4). The SDK
//     refuses a fee above 24,000 photons/byte as a likely units mistake, so
//     25k and 50k tiers could never send.
for (const tier of FEE_TIERS) {
  let error = "";
  try {
    buildPayment({
      scan,
      to: wallet.deriveKey(5).address,
      amount: rxdToPhotons("0.25"),
      feeRate: tier.rate,
      network: "mainnet",
    });
  } catch (e) {
    error = (e as Error).message;
  }
  check(`the "${tier.label}" fee tier builds a payment`, error === "", error.slice(0, 90));
}

// 4d. Max empties the wallet (review M5). Coin selection keeps headroom for a
//     change output, so the old Max never fitted: these three wallets all got
//     "Nothing spendable". Max is every spendable output in, one output out.
{
  const utxo = (seed: string, rxd: string) => ({
    txid: seed.repeat(32),
    vout: 0,
    value: rxdToPhotons(rxd),
    script: p2pkhScript(k0.address),
    height: 400_000,
    ownerAddress: k0.address,
    ownerWif: k0.wif,
    ownerIndex: 0,
    ownerChange: 0,
  });
  const wallets: [string, ScanResult["utxos"]][] = [
    ["one 10 RXD output", [utxo("d1", "10")]],
    ["five 2 RXD outputs", ["d2", "d3", "d4", "d5", "d6"].map((s) => utxo(s, "2"))],
    ["one 0.05 RXD output", [utxo("d7", "0.05")]],
  ];
  for (const [name, utxos] of wallets) {
    const total = utxos.reduce((sum, u) => sum + u.value, 0n);
    const full: ScanResult = { ...scan, utxos, confirmed: total, total };
    for (const tier of FEE_TIERS) {
      const max = maxSendable(full, tier.rate);
      let ok = false;
      let detail = "";
      try {
        const sweep = buildPayment({
          scan: full,
          to: wallet.deriveKey(5).address,
          amount: max,
          feeRate: tier.rate,
          network: "mainnet",
        });
        const outputs = new radiantjs.Transaction(sweep.hex).outputs.length;
        const bytes = BigInt(sweep.hex.length / 2);
        ok =
          sweep.inputsUsed === utxos.length &&
          outputs === 1 &&
          max + sweep.fee === total &&
          sweep.fee >= bytes * tier.rate;
        detail = `max ${max}, fee ${sweep.fee} for ${bytes} bytes, ${outputs} output(s)`;
      } catch (e) {
        detail = `max ${max}: ${(e as Error).message.slice(0, 70)}`;
      }
      check(`Max empties a wallet with ${name} (${tier.label})`, ok, detail);
    }
  }
}

// 4e. More than 200 used addresses on a chain (review M3). Every send uses a
//     change address, and the scan stopped at index 199 but handed out 200 as
//     the next change address, so change from then on never showed up.
{
  const usedChange = wallet.deriveRange(0, 205, 1).map((k) => k.address);
  const used = new Set(usedChange);
  const funded = usedChange[202];
  const client = {
    getHistory: async (address: string) =>
      used.has(address) ? [{ tx_hash: "e1".repeat(32), height: 1 }] : [],
    listUnspent: async (address: string) =>
      address === funded
        ? [
            {
              txid: "e1".repeat(32),
              vout: 0,
              value: rxdToPhotons("5"),
              height: 1,
              script: p2pkhScript(address),
            },
          ]
        : [],
  } as never;
  const result = await scanWallet(client, wallet);
  check(
    "funds past the 200th change address are found",
    result.total === rxdToPhotons("5"),
    `${formatRxd(result.total)} RXD`,
  );
  check(
    "the next change address is the first unused one, and was scanned",
    result.nextChange.index === 205 &&
      result.addresses.some((a) => a.key.address === result.nextChange.address && !a.used),
    `index ${result.nextChange.index}`,
  );
}

// 4f. A failed request must fail the scan (review N3). Errors read as "no
//     history" and "no coins", so a server that dropped mid-scan made the
//     wallet look empty and offered a used address again.
{
  const used0 = wallet.deriveKey(0).address;
  const dropping = (what: "history" | "coins") =>
    ({
      getHistory: async (addressOrHash: string) => {
        if (what === "history" && addressOrHash === used0) throw new Error("server dropped");
        return addressOrHash === used0 ? [{ tx_hash: "e2".repeat(32), height: 1 }] : [];
      },
      listUnspent: async () => {
        if (what === "coins") throw new Error("server dropped");
        return [];
      },
    }) as never;
  const outcome = (client: never) =>
    scanWallet(client, wallet).then(
      () => "the scan went through",
      (e) => (e as Error).message,
    );
  const historyOutcome = await outcome(dropping("history"));
  const coinsOutcome = await outcome(dropping("coins"));
  check("a failed history request fails the scan", historyOutcome === "server dropped", historyOutcome);
  check("a failed coin listing fails the scan", coinsOutcome === "server dropped", coinsOutcome);
}

// 4g. A token on an address with no RXD history is activity (review T1). Token
//     outputs are indexed under their own script hashes, so a token sent to the
//     Receive screen's address stayed invisible and the address was offered
//     again.
{
  const fresh = wallet.deriveKey(0);
  const nftHash = tokenScriptHashesFor(fresh.address)[0].hash;
  const client = {
    getHistory: async (addressOrHash: string) =>
      addressOrHash === nftHash ? [{ tx_hash: "e3".repeat(32), height: 1 }] : [],
    listUnspent: async () => [],
  } as never;
  const result = await scanWallet(client, wallet);
  check(
    "an address holding only a token counts as used",
    result.addresses.some((a) => a.key.address === fresh.address && a.used),
  );
  check(
    "the next receive address moves past it",
    result.nextReceive.index === 1,
    `index ${result.nextReceive.index}`,
  );
}

// 4h. The plan's change is the change output the transaction pays (review
//     Minor): it used to be coin selection's estimate.
{
  const changeScript = p2pkhScript(scan.nextChange.address);
  const changeOut = new radiantjs.Transaction(plan.hex).outputs.find(
    (o: { script: { toHex(): string } }) => o.script.toHex() === changeScript,
  );
  const built = changeOut ? BigInt(changeOut.satoshis) : -1n;
  check("the plan's change is the change output built", plan.change === built, `${plan.change} vs ${built}`);
}

// 4i. A broadcast's answer is checked (review Minor). The server's txid must be
//     ours; the node's "already in block chain" means the payment is out; and a
//     failure says which transaction may have gone out anyway.
{
  const answering = (result: unknown) =>
    ({ broadcastTx: async () => result }) as unknown as ElectrumClient;
  const failing = (message: string) =>
    ({
      broadcastTx: async () => {
        throw new Error(message);
      },
    }) as unknown as ElectrumClient;
  const outcome = async (client: ElectrumClient) => {
    try {
      return { txid: await broadcast(client, plan), error: undefined };
    } catch (e) {
      return { txid: "", error: e as Error & { txid?: string } };
    }
  };
  check("the server's own txid is accepted", (await outcome(answering(plan.txid))).txid === plan.txid);
  const other = await outcome(answering("ff".repeat(32)));
  check(
    "another txid from the server is an error",
    other.error?.message.includes("ff".repeat(32)) === true,
    other.error?.message ?? "accepted",
  );
  const inChain = await outcome(
    failing(
      "daemon error: the transaction was rejected by network rules.\n\ntransaction already in block chain",
    ),
  );
  check("'already in block chain' means it went out", inChain.txid === plan.txid, inChain.error?.message);
  const lost = await outcome(failing("request timed out"));
  check("a failed broadcast names the transaction that may be out", lost.error?.txid === plan.txid);
}

// 4j. A payment whose broadcast failed is checked before another is built
//     (review Minor: "Review" again after the next poll paid twice).
//     The record is kept in chrome.storage.local here (paymentRecordStore.ts),
//     so `store` is what Chrome holds, and a restart is the popup opening on it.
{
  const unknownTx =
    "daemon error: DaemonError({'code': -5, 'message': 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.'})";
  const server = (answer: () => Promise<unknown>) => ({ request: answer }) as unknown as ElectrumClient;
  const has = server(async () => plan.hex);
  const never = server(async () => {
    throw new Error(unknownTx);
  });
  const down = server(async () => {
    throw new Error("request timed out");
  });
  const forged = server(async () => "00");
  const settle = async (client: ElectrumClient, owner = wallet) => {
    try {
      return { sent: await earlierPaymentSent(client, owner), error: "" };
    } catch (e) {
      return { sent: null, error: (e as Error).message };
    }
  };
  const store = new Map<string, string>();
  const browser = chromeStorageOver(store);
  await openOn(browser);
  /** No payment to ask about, and no error either. */
  const nothingToAsk = async (owner = wallet) => {
    const { sent, error } = await settle(has, owner);
    return sent === null && error === "";
  };
  check("with nothing unsettled there is nothing to check", await nothingToAsk());
  await markUnsettled(wallet, plan.txid);
  check("no answer about it is an error, and it stays unsettled", (await settle(down)).error !== "");
  check("a copy that does not hash to it is not taken as sent", (await settle(forged)).error !== "");
  check("the server has it: it went out", (await settle(has)).sent === plan.txid);
  check("and it stays unsettled until the user was told", (await settle(has)).sent === plan.txid);
  await forgetUnsettled(wallet, "ff".repeat(32));
  check("forgetting another payment leaves it", (await settle(has)).sent === plan.txid);
  await forgetUnsettled(wallet, plan.txid);
  check("once forgotten, it is settled", await nothingToAsk());
  await markUnsettled(wallet, plan.txid);
  const unseen = await settle(never);
  check("the server never saw it: another may be built", unseen.sent === null && unseen.error === "", unseen.error);
  check("and it is settled", await nothingToAsk());

  // The user left while it was asked about, and a later payment was lost before the answer.
  const later = "ee".repeat(32);
  await markUnsettled(wallet, plan.txid);
  await settle(
    server(async () => {
      await markUnsettled(wallet, later);
      throw new Error(unknownTx);
    }),
  );
  check("a late answer about one payment does not drop the next", (await settle(down)).error !== "");
  await forgetUnsettled(wallet, later);

  // What a lock or a restart leaves is only what is stored.
  const key = `rxd.wallet.unsettled.mainnet.${wallet.deriveKey(0).address}`;
  await markUnsettled(wallet, plan.txid);
  check("its txid is stored, by network and first address, and nothing else", JSON.stringify([...store]) === JSON.stringify([[key, plan.txid]]), JSON.stringify([...store]));
  check("another address set does not see it", await nothingToAsk(legacy));
  check("nor does the other network", await nothingToAsk(HDWallet.fromMnemonic(MNEMONIC, { network: "testnet" })));
  await forgetUnsettled(wallet, plan.txid);
  check("forgetting it clears the storage", store.size === 0);
  store.set(key, plan.txid);
  await openOn(browser);
  check("a stored one is asked about after a restart", (await settle(has)).sent === plan.txid);
  for (const garbage of ["", "null", plan.txid.slice(1), `${plan.txid}0`, "zz".repeat(32), ` ${plan.txid}`, `${plan.txid}\n`, plan.txid.toUpperCase()]) {
    store.set(key, garbage);
    await openOn(browser);
    const read = await settle(down);
    check(`a stored "${garbage.slice(0, 8)}" of ${garbage.length} characters is no record`, read.sent === null && read.error === "", read.error);
  }
  store.clear();
  await openOn(browser);
  await markUnsettled(wallet, plan.txid);
  await browser.storage.local.set({ [key]: later }); // a newer payment's, written meanwhile by another page
  await forgetUnsettled(wallet, plan.txid);
  check("forgetting a payment late leaves a newer one's stored record", store.get(key) === later);
  store.clear();
  // Two wallets' records, and something else the extension stored.
  const otherKey = `${RECORD_PREFIX}mainnet.${legacy.deriveKey(0).address}`;
  for (const k of [key, otherKey, "rxd.watch.list"]) store.set(k, later);
  await openOn(browser);
  await paymentRecordStore.clear();
  check(
    "clearing the records leaves everything else",
    [...store.keys()].join() === "rxd.watch.list" && storage.keysWithPrefix("").join() === "rxd.watch.list",
    [...store.keys()].join(),
  );
  const refuse = async () => {
    throw new Error("quota");
  };
  await openOn({ storage: { local: { get: async () => ({}), set: refuse, remove: refuse } } });
  await markUnsettled(wallet, plan.txid);
  check("storage that cannot be used does not lose it for this session", (await settle(has)).sent === plan.txid);
  await forgetUnsettled(wallet, plan.txid);
  // Android's "storage that cannot be read is an error" has no counterpart: a
  // record is read from the storage module's copy, which cannot fail. What can
  // fail is the write, and the record store says so (extension only, as is the
  // rest of this section).
  const refused = await paymentRecordStore.set(key, plan.txid).then(
    () => "",
    (e: Error) => e.message,
  );
  check("a write that chrome.storage refuses makes the record store's set reject", refused === "quota", refused || "resolved");

  // The vault is written the same way: a wallet Chrome did not take must not
  // look saved, here or after the popup is opened again.
  const vaultLib = await import("../src/lib/vault");
  const unsaved = await vaultLib
    .saveVault("correct horse battery", { mnemonic: "test test test", network: "mainnet", server: "", label: "t", createdAt: 1 })
    .then(
      () => "",
      (e: Error) => e.message,
    );
  check("a vault that chrome.storage refuses is not reported as saved", unsaved === "quota", unsaved || "resolved");
  check("and no wallet is there afterwards", !vaultLib.hasVault());

  // A record is Chrome's before set resolves, so a popup closed right after the
  // broadcast has not lost it.
  store.clear();
  await openOn(browser);
  const write = browser.storage.local.set;
  let letThrough = () => {};
  browser.storage.local.set = (items) =>
    new Promise<void>((resolve) => {
      letThrough = () => void write(items).then(resolve);
    });
  let resolved = false;
  const writing = paymentRecordStore.set(key, plan.txid).then(() => {
    resolved = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const early = resolved;
  letThrough();
  await writing;
  browser.storage.local.set = write;
  check(
    "the record store's set resolves only after chrome.storage's has",
    !early && resolved && store.get(key) === plan.txid,
    early ? "resolved before the write" : "",
  );
  await paymentRecordStore.removeIf(key, later);
  check(
    "removeIf leaves a different value in place",
    store.get(key) === plan.txid && (await paymentRecordStore.get(key)) === plan.txid,
    String(store.get(key)),
  );

  // Deleting the wallet (clearAll) leaves nothing, in the page or in Chrome.
  store.set("rxd.wallet.vault.v1", "x");
  await openOn(browser);
  const clear = browser.storage.local.clear;
  let cleared = 0;
  browser.storage.local.clear = () => {
    cleared++;
    return clear();
  };
  const clearing = storage.clearAll();
  const emptiedAtOnce = storage.keysWithPrefix("").length === 0; // before Chrome has answered
  await clearing;
  check(
    "clearAll empties the storage module's copy and clears chrome.storage.local",
    emptiedAtOnce && cleared === 1 && store.size === 0,
    `${cleared} clear(s), ${store.size} key(s) left`,
  );

  delete (globalThis as unknown as { chrome?: unknown }).chrome;
  storage.__resetForTests();
}

// 4k. The review sheet reads the signed transaction, not the form (review
//     Minor), and knows which outputs come back to this wallet.
{
  const described = describePayment(plan, scan);
  const [pay, back] = described.outputs;
  check(
    "the decoded payment pays the destination",
    described.outputs.length === 2 &&
      pay.address === wallet.deriveKey(5).address &&
      pay.value === rxdToPhotons("0.25") &&
      !pay.own,
    JSON.stringify(described.outputs, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
  check(
    "and returns the change to the wallet",
    back.address === scan.nextChange.address && back.value === plan.change && back.own,
  );
  check("the fee is inputs minus outputs", described.fee === plan.fee);
  const toSelf = buildPayment({
    scan,
    to: k0.address,
    amount: rxdToPhotons("0.25"),
    network: "mainnet",
  });
  check("a payment to the wallet's own address is marked as such", describePayment(toSelf, scan).outputs[0].own);
}

// 4l. Every input of a payment satisfies its locking script in radiantjs's
//     interpreter, as a node would check it (review Minor: check-multisign.mjs
//     only compared public keys). Three inputs, three addresses, three keys.
{
  const { Interpreter } = radiantjs.Script;
  const flags =
    Interpreter.SCRIPT_ENABLE_SIGHASH_FORKID |
    Interpreter.SCRIPT_VERIFY_STRICTENC |
    Interpreter.SCRIPT_VERIFY_DERSIG |
    Interpreter.SCRIPT_VERIFY_LOW_S |
    Interpreter.SCRIPT_VERIFY_NULLFAIL |
    Interpreter.SCRIPT_VERIFY_SIGPUSHONLY |
    Interpreter.SCRIPT_VERIFY_MINIMALDATA;
  const keys = [0, 1, 2].map((i) => wallet.deriveKey(i));
  const threeScan: ScanResult = {
    ...scan,
    addresses: keys.map((key) => ({ key, used: true, change: 0 })),
    utxos: keys.map((key, i) => ({
      txid: `b${i}`.repeat(32),
      vout: i,
      value: rxdToPhotons("0.4"),
      script: p2pkhScript(key.address),
      height: 400_000,
      ownerAddress: key.address,
      ownerWif: key.wif,
      ownerIndex: key.index,
      ownerChange: 0,
    })),
    confirmed: rxdToPhotons("1.2"),
    total: rxdToPhotons("1.2"),
  };
  const paid = buildPayment({
    scan: threeScan,
    to: wallet.deriveKey(5).address,
    amount: rxdToPhotons("1"),
    network: "mainnet",
  });
  const signed = new radiantjs.Transaction(paid.hex);
  const verifies = (n: number, delta: bigint) => {
    const input = signed.inputs[n];
    const utxo = threeScan.utxos.find(
      (u) => u.txid === Buffer.from(input.prevTxId).toString("hex") && u.vout === input.outputIndex,
    );
    if (!utxo) return false;
    return new Interpreter().verify(
      input.script,
      radiantjs.Script.fromHex(utxo.script),
      signed,
      n,
      flags,
      new radiantjs.crypto.BN((utxo.value + delta).toString()),
    );
  };
  check(
    "all three inputs verify in the script interpreter",
    signed.inputs.length === 3 && [0, 1, 2].every((n) => verifies(n, 0n)),
  );
  check("an input valued one photon off does not", !verifies(0, -1n));
}

// 5. Optional live integration: exercise the app's OWN networking code
//    (`connect` failover + `scanWallet` gap-limit discovery) against mainnet.
if (process.argv.includes("--live")) {
  console.log("\n[live] connecting via src/lib/wallet.connect()…");
  const started = Date.now();
  const { client, endpoint } = await connect("mainnet", undefined, (url) =>
    console.log("       trying " + url),
  );
  check("connect() reached a server", !!endpoint, endpoint);
  check("connect() latched in < 20s", Date.now() - started < 20_000, `${Date.now() - started}ms`);

  const watch = wallet.deriveKey(0);
  const balance = await client.getBalance(watch.address);
  check(
    "getBalance round-trip",
    typeof balance.confirmed === "bigint",
    `${formatRxd(balance.confirmed)} RXD`,
  );

  const tip = await client.request<{ height: number }>("blockchain.headers.subscribe");
  check("chain tip is a real height", (tip?.height ?? 0) > 0, `height ${tip?.height}`);

  const scan = await scanWallet(client, wallet);
  check(
    "scanWallet() completed gap-limit discovery",
    scan.addresses.length >= 40 && typeof scan.total === "bigint",
    `${scan.addresses.length} addresses, ${scan.utxos.length} utxos`,
  );

  // The USD price path, against the real public API (not a stub).
  const { fetchRxdUsd, formatUsdPrice } = await import("../src/lib/price");
  const livePrice = await fetchRxdUsd({ force: true });
  check(
    "live: RXD/USD price fetched from the public API",
    (livePrice?.usd ?? 0) > 0,
    `${livePrice?.source} ${formatUsdPrice(livePrice?.usd ?? 0)} per RXD`,
  );

  // Push updates are only possible if the server implements scripthash
  // subscriptions. If it does not, the backstop poll is what keeps the balance
  // current — so this is worth knowing rather than assuming.
  let pushOk = false;
  let pushDetail = "";
  try {
    const status = await client.subscribe(wallet.deriveKey(0).address, () => {});
    pushOk = true;
    pushDetail = `status ${String(status).slice(0, 12) || "(null)"}`;
  } catch (e) {
    pushDetail = (e as Error).message;
  }
  check("live: server accepts push subscriptions", pushOk, pushDetail);

  // The transaction link we hand to the OS must point at a live explorer: the
  // obvious choices are not all reachable (explorer.radiantblockchain.org, the
  // Photonic default, times out from here).
  const exProbe = await import("../src/lib/explorer");
  const probeUrl = exProbe.explorerTxUrl("0".repeat(63) + "1");
  let explorerOk = false;
  let explorerDetail = "";
  try {
    const res = await fetch(probeUrl as string);
    explorerOk = res.ok;
    explorerDetail = `HTTP ${res.status} · ${new URL(probeUrl as string).host}`;
  } catch (e) {
    explorerDetail = (e as Error).message;
  }
  check("live: block explorer answers a /tx/ link", explorerOk, explorerDetail);

  // MEDIUM-2: independent tip cross-check.
  const primaryTip = await client.request<{ height: number }>(
    "blockchain.headers.subscribe",
  );
  const other = await crossCheckTip("mainnet", endpoint);
  if (other) {
    const drift = Math.abs((primaryTip?.height ?? 0) - other.height);
    check(
      "independent operator agrees on the chain tip",
      drift <= MAX_TIP_DRIFT,
      `${endpoint.replace("wss://", "")}=${primaryTip?.height} vs ${other.operator}=${other.height} (drift ${drift})`,
    );
  } else {
    console.log("       (no independent server reachable — cross-check skipped)");
  }

  client.close();
}

// 6. History: direction, confirmation math and fee, against synthetic txs.
//    A stub client serves pre-built real transactions, so this exercises the
//    actual parser + prevout resolution without touching the network.
{
  const { loadHistory, headerTime } = await import("../src/lib/history");
  const { p2pkhScript: p2pkh, buildTx } = await import("@radiant-core/sdk");

  // A second, foreign wallet to act as the counterparty.
  const foreign = HDWallet.fromMnemonic(
    "legal winner thank year wave sausage worth useful legal winner thank yellow",
    { network: "mainnet" },
  );
  const foreignKey = foreign.deriveKey(0);

  const ours = wallet.deriveKey(0);
  const change = wallet.deriveKey(0, 1);

  // tx0: foreign -> foreign, so the receive below spends a real transaction
  // whose body can be checked against its txid.
  const grand = buildTx({
    address: foreignKey.address,
    wif: foreignKey.wif,
    inputs: [
      {
        txid: "ab".repeat(32),
        vout: 0,
        value: rxdToPhotons("3"),
        script: p2pkh(foreignKey.address),
      },
    ],
    outputs: [{ script: p2pkh(foreignKey.address), value: rxdToPhotons("2") }],
    feeRate: 10_000n,
    network: "mainnet",
  });

  // tx1: foreign -> us, 1 RXD.  (a receive)
  const funding = buildTx({
    address: foreignKey.address,
    wif: foreignKey.wif,
    inputs: [
      {
        txid: grand.txid,
        vout: 0,
        value: rxdToPhotons("2"),
        script: p2pkh(foreignKey.address),
      },
    ],
    outputs: [{ script: p2pkh(ours.address), value: rxdToPhotons("1") }],
    feeRate: 10_000n,
    network: "mainnet",
  });

  // tx2: us -> foreign, 0.5 RXD.  (a send; change returns to us)
  const spend = buildTx({
    address: change.address,
    wif: ours.wif,
    inputs: [
      {
        txid: funding.txid,
        vout: 0,
        value: rxdToPhotons("1"),
        script: p2pkh(ours.address),
      },
    ],
    outputs: [{ script: p2pkh(foreignKey.address), value: rxdToPhotons("0.5") }],
    feeRate: 10_000n,
    network: "mainnet",
  });

  const tip = 105;
  // 80-byte header with timestamp 1700000000 at byte offset 68.
  const ts = 1_700_000_000;
  const tsLe = Buffer.alloc(4);
  tsLe.writeUInt32LE(ts, 0);
  const header =
    "00".repeat(68) + tsLe.toString("hex") + "ffff7f20" + "00000000";

  check("headerTime parses block time", headerTime(header) === ts, String(ts));

  const stub = {
    getHistory: async (addr: string) =>
      addr === ours.address
        ? [
            { tx_hash: funding.txid, height: 100 },
            { tx_hash: spend.txid, height: 101 },
          ]
        : [],
    getTransaction: async (txid: string) => {
      if (txid === grand.txid) return grand.hex;
      if (txid === funding.txid) return funding.hex;
      if (txid === spend.txid) return spend.hex;
      throw new Error("unknown tx " + txid);
    },
    request: async (method: string, ...params: unknown[]) => {
      if (method === "blockchain.headers.subscribe") return { height: tip };
      if (method === "blockchain.block.header") return header;
      throw new Error("unexpected method " + method + " " + params.length);
    },
  } as never;

  const result = await loadHistory(
    stub,
    [
      { key: ours, used: true, change: 0 },
      { key: change, used: true, change: 1 },
    ],
    { limit: 10 },
  );

  check("history returns both txs", result.entries.length === 2, `${result.entries.length}`);
  check("tip height propagated", result.tipHeight === tip, String(result.tipHeight));

  const incoming = result.entries.find((e) => e.txid === funding.txid)!;
  const outgoing = result.entries.find((e) => e.txid === spend.txid)!;

  check(
    "receive detected with correct amount",
    incoming?.direction === "received" && incoming.net === rxdToPhotons("1"),
    `${incoming?.direction} ${incoming?.net}`,
  );
  check(
    "receive confirmations = tip - height + 1",
    incoming?.confirmations === 6,
    String(incoming?.confirmations),
  );
  check(
    "send detected with negative net",
    outgoing?.direction === "sent" && outgoing.net < 0n,
    `${outgoing?.direction} ${outgoing?.net}`,
  );
  check(
    "send confirmations = tip - height + 1",
    outgoing?.confirmations === 5,
    String(outgoing?.confirmations),
  );
  check(
    "fee computed for a fully-owned send",
    typeof outgoing?.fee === "bigint" && outgoing.fee > 0n,
    String(outgoing?.fee),
  );
  check(
    "block time attached",
    incoming?.time === ts && outgoing?.time === ts,
  );

  // A "✓ proven" row showed amounts from a body nobody checked (review N1). The
  // proof covers the txid, so every body behind a row must hash to its txid.
  check(
    "rows whose bodies all hash to their txids are bound",
    result.entries.length === 2 && result.entries.every((e) => e.bound === true),
    result.entries.map((e) => String(e.bound)).join(", "),
  );
  const forgedTxid = "cd".repeat(32);
  const lying = {
    ...(stub as object),
    getHistory: async (addr: string) =>
      addr === ours.address
        ? [
            { tx_hash: forgedTxid, height: 102 },
            { tx_hash: spend.txid, height: 101 },
          ]
        : [],
    getTransaction: async (txid: string) => {
      if (txid === forgedTxid) return funding.hex; // a real body, but another txid's
      if (txid === spend.txid) return spend.hex;
      if (txid === funding.txid) return grand.hex; // spend's previous transaction, forged
      throw new Error("unknown tx " + txid);
    },
  } as never;
  const lied = await loadHistory(
    lying,
    [
      { key: ours, used: true, change: 0 },
      { key: change, used: true, change: 1 },
    ],
    { limit: 10 },
  );
  check(
    "a body that does not hash to its txid is refused",
    !lied.entries.some((e) => e.txid === forgedTxid),
    `${lied.entries.length} row(s)`,
  );
  const forgedPrev = lied.entries.find((e) => e.txid === spend.txid);
  check(
    "a row whose previous transaction was forged is not bound",
    forgedPrev?.bound === false,
    String(forgedPrev?.bound),
  );

  // Who a sent payment paid: the first ordinary address output that is not ours.
  const other = foreign.deriveKey(1);
  const token = (address: string) => ftScript(address, packRef("ef".repeat(32), 0));
  const paidTo = async (scripts: string[], spends = funding.txid, value = 1_000) => {
    const tx = new radiantjs.Transaction();
    tx.uncheckedAddInput(
      new radiantjs.Transaction.Input({ prevTxId: spends, outputIndex: 0, script: radiantjs.Script.empty() }),
    );
    for (const script of scripts) {
      tx.addOutput(new radiantjs.Transaction.Output({ script: radiantjs.Script.fromHex(script), satoshis: value }));
    }
    const { entries } = await loadHistory(
      {
        ...(stub as object),
        getHistory: async (addr: string) => (addr === ours.address ? [{ tx_hash: tx.id, height: 102 }] : []),
        getTransaction: async (txid: string) =>
          txid === tx.id ? tx.uncheckedSerialize() : txid === funding.txid ? funding.hex : grand.hex,
      } as never,
      [
        { key: ours, used: true, change: 0 },
        { key: change, used: true, change: 1 },
      ],
    );
    return `${entries[0]?.direction} ${entries[0]?.paidTo}`;
  };
  const [mine, theirs, others] = [change.address, foreignKey.address, other.address].map((a) => p2pkh(a));
  for (const [what, got, want] of [
    ["one outside address and change", await paidTo([theirs!, mine!]), `sent ${foreignKey.address}`],
    ["change first", await paidTo([mine!, theirs!]), `sent ${foreignKey.address}`],
    ["two outside addresses", await paidTo([others!, theirs!, mine!]), `sent ${other.address}`],
    ["a token output and change", await paidTo([token(foreignKey.address), mine!]), "sent undefined"],
    ["a script that is not an address", await paidTo(["6a0568656c6c6f", mine!]), "sent undefined"],
    ["a script hash", await paidTo([`a914${"11".repeat(20)}87`, mine!]), "sent undefined"],
    ["a payment received", await paidTo([mine!, theirs!], grand.txid), "received undefined"],
    ["a payment to itself", await paidTo([mine!, theirs!], funding.txid, 100_000_000), "self undefined"],
  ] as const) {
    check(`who was paid: ${what}`, got === want, got);
  }
}

// 6b. History edge cases (review Minor): a failed tip request made the tip 0, so
//     the cross-check showed every wallet 491,937 blocks away; and mempool rows
//     at height -1 (an unconfirmed parent) sorted after every confirmed row and
//     fell off the 25-row list.
{
  const { loadHistory } = await import("../src/lib/history");
  const me = wallet.deriveKey(0);
  const paying = (seed: number) => {
    const tx = new radiantjs.Transaction();
    tx.uncheckedAddInput(
      new radiantjs.Transaction.Input({
        prevTxId: seed.toString(16).padStart(64, "0"),
        outputIndex: 0,
        script: radiantjs.Script.empty(),
      }),
    );
    tx.addOutput(
      new radiantjs.Transaction.Output({
        script: radiantjs.Script.fromHex(p2pkhScript(me.address)),
        satoshis: 1_000 + seed,
      }),
    );
    return { hex: tx.uncheckedSerialize() as string, txid: tx.id as string };
  };
  const txs = Array.from({ length: 32 }, (_, i) => paying(i + 1));
  const rows = [
    ...txs.slice(0, 30).map((t, i) => ({ tx_hash: t.txid, height: 480_000 + i })),
    { tx_hash: txs[30].txid, height: -1 },
    { tx_hash: txs[31].txid, height: 0 },
  ];
  const bodies = new Map(txs.map((t) => [t.txid, t.hex]));
  const server = (tip: () => Promise<unknown>) =>
    ({
      getHistory: async () => rows,
      getTransaction: async (txid: string) => {
        const hex = bodies.get(txid);
        if (!hex) throw new Error("unknown transaction");
        return hex;
      },
      request: async (method: string) => {
        if (method === "blockchain.headers.subscribe") return tip();
        if (method === "blockchain.block.header") return "00".repeat(80);
        throw new Error(`not served: ${method}`);
      },
    }) as never;
  const addresses = [{ key: me, used: true, change: 0 }];
  const listed = await loadHistory(server(async () => ({ height: 480_100 })), addresses, { limit: 25 });
  const heights = listed.entries.map((e) => e.height);
  check(
    "both kinds of mempool row are listed first",
    heights.length === 25 && heights[0] <= 0 && heights[1] <= 0 && heights.includes(-1),
    heights.slice(0, 3).join(", "),
  );
  const noTip = await loadHistory(
    server(async () => {
      throw new Error("dropped");
    }),
    addresses,
    { limit: 25 },
  );
  const last = listed.entries;
  const reload = (methods: object) =>
    loadHistory(Object.assign(server(async () => ({ height: 480_101 })), methods), addresses, { limit: 25, last });
  const dropped = async () => {
    throw new Error("dropped");
  };
  const unread = await reload({ getTransaction: dropped });
  check(
    "a reload that cannot read a payment keeps its last row, with the confirmations of now",
    unread.entries.length === 25 &&
      unread.entries.every((e, i) => {
        const was = last[i]!;
        return e.txid === was.txid && e.net === was.net && e.confirmations === (e.height > 0 ? was.confirmations + 1 : 0);
      }),
  );
  check("and says that it is not complete", !unread.complete && listed.complete);
  const failed = await reload({ getHistory: dropped });
  check(
    "a reload that cannot read the list of payments keeps every row, and still gives the tip",
    failed.entries.map((e) => e.txid).join() === last.map((e) => e.txid).join() &&
      failed.tipHeight === 480_101 && failed.totalKnown === null && !failed.complete,
  );
  check("a tip the server did not give is unknown, not 0", noTip.tipHeight === null, String(noTip.tipHeight));
  check(
    "a row in a block still counts as confirmed",
    noTip.entries.some((e) => e.height > 0 && e.confirmations >= 1),
  );
}

// 7. Session policy: how long an unlock survives closing the popup (extension
//    only; the Android build has its screen-security and auto-lock checks here).
//    A tampered or unrecognised value must not silently grant a long session —
//    the same reasoning as the Android build's auto-lock policy, but the mechanism
//    is different: the popup is destroyed rather than backgrounded, so the unlock
//    is bounded by a timestamp instead of a visibility listener.
{
  const session = await import("../src/lib/session");

  check(
    "missing unlock timeout falls back to the default",
    session.parseUnlockTimeoutMs(null) === session.DEFAULT_UNLOCK_TIMEOUT_MS,
  );
  check(
    "garbage unlock timeout falls back to the default",
    session.parseUnlockTimeoutMs("soon") === session.DEFAULT_UNLOCK_TIMEOUT_MS &&
      session.parseUnlockTimeoutMs("-1") === session.DEFAULT_UNLOCK_TIMEOUT_MS,
  );
  check(
    "an offered unlock timeout is honoured",
    session.parseUnlockTimeoutMs("0") === 0 &&
      session.parseUnlockTimeoutMs(String(60_000)) === 60_000,
  );

  session.saveUnlockTimeoutMs(15 * 60_000);
  check(
    "unlock timeout round-trips through storage",
    session.loadUnlockTimeoutMs() === 15 * 60_000,
    String(session.loadUnlockTimeoutMs()),
  );

  const secrets = {
    mnemonic: "test test test",
    network: "mainnet",
    server: "",
    label: "t",
    createdAt: 1,
  } as never;

  await session.saveSession(secrets, 60_000);
  check("a live session is restored", (await session.loadSession()) !== null);

  await session.saveSession(secrets, 0);
  check(
    "a zero timeout stores nothing (lock immediately)",
    (await session.loadSession()) === null,
  );

  await session.saveSession(secrets, 1);
  await new Promise((r) => setTimeout(r, 10));
  check("an expired session is refused", (await session.loadSession()) === null);

  await session.saveSession(secrets, 60_000);
  await session.clearSession();
  check("clearing drops the session", (await session.loadSession()) === null);
}

// 8. Vault policy + KDF upgrade (security report MEDIUM-1 / L4).
//    Uses the real storage module + the real WebCrypto, so this exercises the
//    actual encrypt/decrypt/upgrade path rather than a mock. Outside an extension
//    storage.ts is its in-memory copy alone; it starts empty here.
{
  storage.__resetForTests();

  const vault = await import("../src/lib/vault");
  const secrets = {
    mnemonic: "test test test",
    network: "mainnet" as const,
    server: "",
    label: "t",
    createdAt: 1,
  };

  check("6-char passphrase rejected by policy", vault.checkPassphrase("abc123") !== null);
  check(
    "12-char passphrase accepted",
    vault.checkPassphrase("correct horse battery") === null,
  );
  check(
    "repetitive passphrase rejected",
    vault.checkPassphrase("aaaaaaaaaaaaaaaa") !== null,
  );

  let policyEnforced = false;
  try {
    await vault.saveVault("abc123", secrets);
  } catch {
    policyEnforced = true;
  }
  check("saveVault enforces the policy", policyEnforced);

  await vault.saveVault("correct horse battery", secrets);
  const meta = vault.readVaultMeta();
  check("new vault uses 600k iterations", meta?.iterations === 600_000, String(meta?.iterations));
  check("new vault is schema 2", meta?.schema === 2, String(meta?.schema));
  check(
    "vault round-trips",
    (await vault.unlockVault("correct horse battery")).mnemonic === secrets.mnemonic,
  );

  // Setup that could not connect went back to the welcome screen with this
  // vault saved, and a second Create replaced it (review K7).
  let overwriteError = "";
  try {
    await vault.saveVault("another long passphrase", { ...secrets, mnemonic: "other words" });
  } catch (e) {
    overwriteError = (e as Error).message;
  }
  const kept = await vault.unlockVault("correct horse battery").then(
    (s) => s.mnemonic === secrets.mnemonic,
    () => false,
  );
  check(
    "saveVault never replaces a wallet already on the device",
    overwriteError !== "" && kept,
    overwriteError || "replaced",
  );

  // Switching the address set re-encrypts the vault, so the value must survive
  // and the passphrase must still guard it.
  const switched = await vault.updateVaultSettings("correct horse battery", {
    coinType: 0,
  });
  check("coin type is stored by a switch", switched.coinType === 0, String(switched.coinType));
  check(
    "re-encrypted vault keeps the new coin type",
    (await vault.unlockVault("correct horse battery")).coinType === 0,
  );
  await vault.updateVaultSettings("correct horse battery", { coinType: 512 });
  check(
    "switching back restores the default set",
    (await vault.unlockVault("correct horse battery")).coinType === 512,
  );
  let deriveGuard = false;
  try {
    await vault.updateVaultSettings("wrong horse battery", { coinType: 0 });
  } catch {
    deriveGuard = true;
  }
  check("a wrong passphrase cannot change the address set", deriveGuard);

  // Hand-build a LEGACY vault: schema 1, 310k iterations, 6-char passphrase.
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const baseKey = await crypto.subtle.importKey(
    "raw",
    enc.encode("oldpass1"),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const oldKey = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 310_000, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const oldCt = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    oldKey,
    enc.encode(JSON.stringify(secrets)),
  );
  const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
  storage.setItem(
    "rxd.wallet.vault.v1",
    JSON.stringify({
      v: 1,
      kdf: "PBKDF2-SHA256",
      iterations: 310_000,
      salt: b64(salt),
      iv: b64(iv),
      ct: b64(new Uint8Array(oldCt)),
      createdAt: 1,
    }),
  );

  check("legacy vault reported as needing upgrade", vault.needsKdfUpgrade());
  check(
    "legacy 6-char passphrase still unlocks",
    (await vault.unlockVault("oldpass1")).mnemonic === secrets.mnemonic,
  );
  const upgraded = vault.readVaultMeta();
  check(
    "legacy vault auto-upgraded to 600k / schema 2",
    upgraded?.iterations === 600_000 && upgraded?.schema === 2,
    `${upgraded?.iterations}/${upgraded?.schema}`,
  );
  check(
    "upgraded vault still opens with the same passphrase",
    (await vault.unlockVault("oldpass1")).mnemonic === secrets.mnemonic,
  );

  // Tampered KDF parameters must be refused, not honoured.
  const tampered = JSON.parse(storage.getItem("rxd.wallet.vault.v1")!);
  tampered.iterations = 1_000;
  storage.setItem("rxd.wallet.vault.v1", JSON.stringify(tampered));
  let tamperRejected = false;
  try {
    await vault.unlockVault("oldpass1");
  } catch {
    tamperRejected = true;
  }
  check("absurd stored iteration count rejected", tamperRejected);

  // Review Minor: createdAt was rewritten on every re-encryption.
  vault.deleteVault();
  await vault.saveVault("correct horse battery", secrets);
  const createdAt = vault.readVaultMeta()?.createdAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await vault.updateVaultSettings("correct horse battery", { label: "renamed" });
  check(
    "re-encrypting keeps the vault's creation time",
    vault.readVaultMeta()?.createdAt === createdAt,
    `${createdAt} -> ${vault.readVaultMeta()?.createdAt}`,
  );

  // Review Minor: there was no way to change the passphrase.
  await vault.changePassphrase("correct horse battery", "a different long passphrase");
  check(
    "a changed passphrase opens the vault",
    (await vault.unlockVault("a different long passphrase")).mnemonic === secrets.mnemonic,
  );
  const oldOne = await vault.unlockVault("correct horse battery").then(
    () => "opened",
    (e: Error) => e.message,
  );
  check("and the old one no longer does", oldOne === "Wrong passphrase", oldOne);
  check("changing it keeps the creation time", vault.readVaultMeta()?.createdAt === createdAt);
  const weak = await vault.changePassphrase("a different long passphrase", "short").then(
    () => "",
    (e: Error) => e.message,
  );
  check("the new passphrase must meet the policy", weak !== "", weak);

  // Review Minor: no backoff on wrong passphrases. Three free tries, then each
  // try waits, doubling; the wait is stored, so a restart does not clear it.
  // Unlock, payment confirmation, reveal and the address-set switch all go
  // through unlockVault.
  vault.deleteVault();
  await vault.saveVault("correct horse battery", secrets);
  for (let i = 0; i < 4; i++) await vault.unlockVault("wrong horse battery").catch(() => undefined);
  const waiting = await vault.unlockVault("correct horse battery").then(
    () => "opened",
    (e: Error) => e.message,
  );
  check("after four wrong passphrases even the right one waits", /try again in/i.test(waiting), waiting);
  const stored = JSON.parse(storage.getItem("rxd.wallet.passphraseWait") ?? "{}");
  stored.until = Date.now() - 1; // as time passing would
  storage.setItem("rxd.wallet.passphraseWait", JSON.stringify(stored));
  check(
    "once the wait is over, the right passphrase opens it",
    (await vault.unlockVault("correct horse battery")).mnemonic === secrets.mnemonic,
  );
  const fresh = await vault.unlockVault("wrong horse battery").then(
    () => "opened",
    (e: Error) => e.message,
  );
  check("and a success starts the count again", fresh === "Wrong passphrase", fresh);
}

// 9. Step-up authentication before spending.
//    The failure mode worth asserting is a payment being authorised with a secret
//    that does not belong to the wallet on screen.
{
  const vault = await import("../src/lib/vault");
  const reauth = await import("../src/lib/reauth");

  const mine: vault.WalletSecrets = {
    mnemonic: "test test test",
    network: "mainnet",
    server: "",
    label: "t",
    createdAt: 1,
  };
  // Section 8 left a deliberately tampered vault behind; start from an empty
  // device, since saveVault never replaces a wallet.
  vault.deleteVault();
  await vault.saveVault("correct horse battery", mine);

  let confirmed = true;
  try {
    await reauth.confirmWithPassphrase("correct horse battery", mine);
  } catch {
    confirmed = false;
  }
  check("passphrase confirms the wallet on screen", confirmed);

  let wrongPassphraseRejected = false;
  try {
    await reauth.confirmWithPassphrase("wrong horse battery", mine);
  } catch {
    wrongPassphraseRejected = true;
  }
  check("wrong passphrase cannot authorise a payment", wrongPassphraseRejected);

  let foreignWalletRejected = false;
  try {
    await reauth.confirmWithPassphrase("correct horse battery", {
      ...mine,
      mnemonic: "other words entirely here",
    });
  } catch {
    foreignWalletRejected = true;
  }
  check(
    "a secret belonging to another wallet is refused",
    foreignWalletRejected,
  );

  // The same words with another BIP39 passphrase or account are another wallet.
  const otherExtension = await reauth
    .confirmWithPassphrase("correct horse battery", { ...mine, bip39Passphrase: "extra" })
    .then(() => false, () => true);
  const otherAccount = await reauth
    .confirmWithPassphrase("correct horse battery", { ...mine, account: 1 })
    .then(() => false, () => true);
  check("another BIP39 passphrase or account is another wallet", otherExtension && otherAccount);
}

// 9a. A server that cannot be reached is left alone (review Minor). The socket
//     closes before connect()'s catch runs, so the SDK has already scheduled a
//     reconnect, and its timer reopened the client that catch closed: every
//     dead candidate kept reconnecting, even after the wallet locked.
{
  const walletLib = await import("../src/lib/wallet");
  const opened: string[] = [];
  class DeadSocket {
    url: string;
    readyState = 0;
    listeners: Record<string, ((ev: unknown) => void)[]> = {};
    constructor(url: string) {
      this.url = url;
      opened.push(url);
      setTimeout(() => {
        this.readyState = 3;
        this.emit("error", {});
        this.emit("close", {});
      }, 1);
    }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      (this.listeners[type] ??= []).push(fn);
    }
    removeEventListener() {}
    emit(type: string, ev: unknown) {
      for (const fn of this.listeners[type] ?? []) fn(ev);
    }
    send() {
      throw new Error("not open");
    }
    close() {}
  }
  const g = globalThis as { WebSocket?: unknown };
  const realSocket = g.WebSocket;
  g.WebSocket = DeadSocket;
  try {
    await walletLib
      .connect("mainnet", undefined, undefined, {
        candidates: ["wss://dead.invalid"],
        budgetMs: 3_000,
        connectTimeoutMs: 1_000,
      })
      .catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 1_300));
  } finally {
    g.WebSocket = realSocket;
  }
  check(
    "a server that failed to connect is not retried in the background",
    opened.length === 1,
    `${opened.length} socket(s)`,
  );
}

// 9. Connection failure handling (security of expectations: fail fast, say why).
{
  const walletLib = await import("../src/lib/wallet");
  const servers = await import("../src/lib/servers");

  // MEDIUM-2 quorum: the tip cross-check only proves anything across DISTINCT
  // operators. Two hosts behind one administrator are one opinion, so the
  // selector must never hand back the same operator twice — which is exactly what
  // taking the first two of independentServers() did once rxdexplorer.com (the
  // maintainer's own server) became the default primary.
  const curated = servers.SERVERS.mainnet;
  const fromDefault = servers.crossCheckCandidates("mainnet", curated[0].url);
  check(
    "cross-check peers come from distinct operators",
    fromDefault.length === 2 &&
      new Set(fromDefault.map((p) => p.operator)).size === 2 &&
      !fromDefault.some((p) => p.operator === curated[0].operator),
    fromDefault.map((p) => `wss://${p.operator}`).join(" + "),
  );
  const fromCore = servers.crossCheckCandidates(
    "mainnet",
    "wss://electrumx.radiantcore.org:443",
  );
  check(
    "two hosts of one administrator count as one peer",
    fromCore.filter((p) => p.operator === "radiant4people.com").length === 1,
    fromCore.map((p) => p.operator).join(" + "),
  );

  // Review Minor: with another operator chosen, the cross-check asked
  // rxdexplorer.com first, the server the README says choosing another avoids.
  const fromOther = servers.crossCheckCandidates("mainnet", "wss://electrumx.radiant4people.com:50022");
  check(
    "with another operator chosen, the cross-check never asks the default one",
    fromOther.length >= 1 && !fromOther.some((p) => p.operator === curated[0].operator),
    fromOther.map((p) => p.operator).join(" + "),
  );

  // Review Minor: the cross-check opened a new connection on every poll.
  {
    const opened: string[] = [];
    class TipSocket {
      url: string;
      readyState = 0;
      listeners: Record<string, ((ev: unknown) => void)[]> = {};
      constructor(url: string) {
        this.url = url;
        opened.push(url);
        setTimeout(() => {
          this.readyState = 1;
          this.emit("open", {});
        }, 1);
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      removeEventListener() {}
      emit(type: string, ev: unknown) {
        for (const fn of this.listeners[type] ?? []) fn(ev);
      }
      send(payload: string) {
        const { id } = JSON.parse(payload);
        const result = { height: 500_000, hex: "00".repeat(80) };
        setTimeout(() => this.emit("message", { data: JSON.stringify({ jsonrpc: "2.0", id, result }) }), 1);
      }
      close() {
        this.readyState = 3;
        setTimeout(() => this.emit("close", {}), 1);
      }
    }
    const g = globalThis as { WebSocket?: unknown };
    const realSocket = g.WebSocket;
    g.WebSocket = TipSocket;
    try {
      await walletLib.crossCheckTip("mainnet", curated[0].url);
      await walletLib.crossCheckTip("mainnet", curated[0].url);
    } finally {
      (walletLib as { closeTipPeers?: () => void }).closeTipPeers?.();
      g.WebSocket = realSocket;
    }
    check("two cross-checks share one connection", opened.length === 1, `${opened.length} connection(s)`);
  }

  const verified = servers.SERVERS.mainnet
    .filter((s) => s.verified)
    .map((s) => s.url);
  const auto = servers.autoCandidates("mainnet");
  check(
    "auto-connect tries only verified endpoints",
    auto.length === verified.length && auto.every((u) => verified.includes(u)),
    `${auto.length} endpoint(s): ${auto.map((u) => u.replace("wss://", "")).join(", ")}`,
  );
  const hostOf = (url: string) => url.replace(/^wss:\/\//, "").split(":")[0];
  check(
    "every endpoint is wss:// on a hostname, never a bare IP",
    servers.SERVERS.mainnet.every(
      (s) =>
        s.url.startsWith("wss://") &&
        !/^\d{1,3}(\.\d{1,3}){3}$/.test(hostOf(s.url)),
    ),
    servers.SERVERS.mainnet.map((s) => hostOf(s.url)).join(", "),
  );

  // The tip cross-check only proves anything across *distinct* operators, so a
  // list that has collapsed to one administrator has quietly lost quorum.
  const operators = new Set(servers.SERVERS.mainnet.map((s) => s.operator));
  check(
    "at least two distinct operators remain for the tip cross-check",
    operators.size >= 2,
    `${servers.SERVERS.mainnet.length} known, ${operators.size} operator(s): ${[
      ...operators,
    ].join(", ")}`,
  );

  // Unreachable endpoints must fail fast rather than hang.
  const started = Date.now();
  let message = "";
  try {
    await walletLib.connect("mainnet", undefined, undefined, {
      candidates: ["wss://127.0.0.1:9", "wss://127.0.0.1:10"],
      budgetMs: 6_000,
      connectTimeoutMs: 3_000,
    });
  } catch (e) {
    message = (e as Error).message;
  }
  const elapsed = Date.now() - started;
  check("dead endpoints give up inside the budget", elapsed < 7_000, `${elapsed}ms`);
  check("failure names the hosts that were tried", /127\.0\.0\.1/.test(message));
  check(
    "failure suggests a cause a user can act on",
    /connection may be down/.test(message),
    JSON.stringify(message.split("\n")[0]),
  );

  // A blackholed host (packets dropped) is the case the user actually hit: no
  // refusal, just silence. Verify the per-attempt timeout and the overall budget
  // bound it, instead of the old ~70s of trying every dead host in turn.
  const silent = Date.now();
  let silentMessage = "";
  try {
    await walletLib.connect("mainnet", undefined, undefined, {
      // TEST-NET-1: reserved, never routed, so connections hang rather than fail.
      candidates: [
        "wss://192.0.2.1:50022",
        "wss://192.0.2.2:50022",
        "wss://192.0.2.3:50022",
      ],
      budgetMs: 5_000,
      connectTimeoutMs: 2_000,
    });
  } catch (e) {
    silentMessage = (e as Error).message;
  }
  const silentElapsed = Date.now() - silent;
  check(
    "blackholed hosts are bounded by the budget",
    silentElapsed < 7_000,
    `${silentElapsed}ms for 3 unreachable hosts, 5s budget`,
  );
  check(
    "unattempted hosts are reported as skipped",
    /out of time/.test(silentMessage) || /timed out/.test(silentMessage),
    JSON.stringify(silentMessage.split("\n").slice(3).join(" | ").slice(0, 120)),
  );

  // Offline should be reported as offline, not as "server down".
  let stubbed = false;
  try {
    Object.defineProperty(globalThis.navigator, "onLine", {
      value: false,
      configurable: true,
    });
    stubbed = true;
  } catch {
    /* read-only in this runtime */
  }
  if (stubbed) {
    const offlineMsg = walletLib.connectFailureMessage("mainnet", []);
    check("offline is reported as offline", /offline/i.test(offlineMsg), offlineMsg);
  } else {
    console.log("       (navigator.onLine not stubbable here — offline case skipped)");
  }
}

// 12. USD price: formatting, caching and graceful failure.
{
  const price = await import("../src/lib/price");

  // RXD trades in fractions of a cent, so small amounts must not look like
  // rounding noise.
  check(
    "fiat below a cent reads '< $0.01'",
    price.formatUsdBalance(100_000_000n, 0.0000286) === "< $0.01",
    price.formatUsdBalance(100_000_000n, 0.0000286),
  );
  check("zero balance reads '$0.00'", price.formatUsdBalance(0n, 0.0000286) === "$0.00");
  check(
    "ordinary amount reads as dollars",
    price.formatUsdBalance(10_000_000_000n, 2.5) === "$250.00",
    price.formatUsdBalance(10_000_000_000n, 2.5),
  );
  check("unit price keeps significant digits", price.formatUsdPrice(0.00002862) === "$0.0000286", price.formatUsdPrice(0.00002862));
  check("unit price for a 'normal' coin", price.formatUsdPrice(12.5) === "$12.50");
  check("no price, no string", price.formatUsdPrice(0) === "");

  // Cache + fallback, with a stubbed fetch and empty storage.
  storage.__resetForTests();

  let calls = 0;
  const goodFetch = (async (url: string) => {
    calls++;
    return {
      ok: true,
      json: async () =>
        String(url).includes("coingecko")
          ? { radiant: { usd: 0.00003 } }
          : { quotes: { USD: { price: 0.00004 } } },
    };
  }) as unknown as typeof fetch;

  const first = await price.fetchRxdUsd({ fetchImpl: goodFetch, now: 1_000 });
  check(
    "fetches a price and names the source",
    first?.usd === 0.00003 && first?.source === "coingecko" && !first?.stale,
    `${first?.source} ${first?.usd}`,
  );

  const cached = await price.fetchRxdUsd({ fetchImpl: goodFetch, now: 1_000 + 30_000 });
  check("reuses the cache inside the TTL", calls === 1 && cached?.usd === 0.00003, `${calls} request(s)`);

  await price.fetchRxdUsd({ fetchImpl: goodFetch, now: 1_000 + 10 * 60_000 });
  check("refetches once the TTL expires", calls === 2, `${calls} request(s)`);

  const offlineFetch = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  const stale = await price.fetchRxdUsd({ fetchImpl: offlineFetch, now: 1_000 + 20 * 60_000 });
  check(
    "offline falls back to the cached price, marked stale",
    stale?.usd === 0.00003 && stale?.stale === true,
    `stale=${stale?.stale}`,
  );

  // Review Minor: the cache had no maximum age, so a price from weeks ago
  // showed as merely stale.
  const weekOld = await price.fetchRxdUsd({ fetchImpl: offlineFetch, now: 1_000 + 7 * 86_400_000 });
  check("a cached price older than a day is not shown", weekOld === null, JSON.stringify(weekOld));

  storage.__resetForTests();
  const nothing = await price.fetchRxdUsd({ fetchImpl: offlineFetch, now: 5_000 });
  check("returns null (not a throw) when nothing is available", nothing === null);
}

// 13. Live balance updates: what gets watched, debouncing, and teardown.
{
  const live = await import("../src/lib/liveUpdates");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // Fixture: two addresses with history, then unused ones.
  const addr = (address: string, used: boolean) =>
    ({ key: { address } as never, used, change: 0 });

  const addresses = [
    addr("used0", true),
    addr("used1", true),
    addr("unused0", false),
    addr("unused1", false),
    addr("unused2", false),
    addr("unused3", false),
  ];

  check(
    "watches used addresses plus a lookahead",
    JSON.stringify(live.watchTargets(addresses, 3)) ===
      JSON.stringify(["used0", "used1", "unused0", "unused1", "unused2"]),
    live.watchTargets(addresses, 3).join(","),
  );

  function makeFake() {
    const listeners = new Map<string, (s: string | null) => void>();
    const unsubscribed: string[] = [];
    const refuse = new Set<string>();
    return {
      listeners,
      unsubscribed,
      refuse,
      subscribe: async (a: string, cb: (s: string | null) => void) => {
        if (refuse.has(a)) throw new Error("refused");
        listeners.set(a, cb);
        return "status";
      },
      unsubscribe: async (a: string) => {
        unsubscribed.push(a);
        listeners.delete(a);
        return true;
      },
      emit: (a: string) => listeners.get(a)?.("changed"),
    };
  }

  const fake = makeFake();
  let changes = 0;
  const handle = await live.watchWalletAddresses(
    fake as never,
    addresses,
    () => {
      changes++;
    },
    { lookahead: 3, debounceMs: 40, settleMs: 60 },
  );
  check("subscribes to every target", handle.subscribed.length === 5, `${handle.subscribed.length}`);
  check("nothing was refused", handle.failed.length === 0);

  // The subscription's own echo must not trigger a scan (that was the loop risk).
  fake.emit("used0");
  await sleep(90);
  check("ignores notifications inside the settle window", changes === 0, `${changes} change(s)`);

  await sleep(80);
  fake.emit("used0");
  fake.emit("used1");
  fake.emit("unused0");
  await sleep(140);
  check("coalesces a burst into one re-scan", changes === 1, `${changes} change(s)`);

  await handle.dispose();
  check(
    "dispose unsubscribes everything",
    fake.unsubscribed.length === 5,
    `${fake.unsubscribed.length} unsubscribed`,
  );
  fake.emit("used0");
  await sleep(140);
  check("no callbacks after dispose", changes === 1, `${changes} change(s)`);

  // A server that caps subscriptions must not break the rest.
  const picky = makeFake();
  picky.refuse.add("unused0");
  const handle2 = await live.watchWalletAddresses(
    picky as never,
    addresses,
    () => {},
    { lookahead: 3, settleMs: 0 },
  );
  check(
    "a refused subscription is reported, not fatal",
    handle2.failed.length === 1 && handle2.subscribed.length === 4,
    `${handle2.subscribed.length} ok / ${handle2.failed.length} refused`,
  );
  await handle2.dispose();

  // The fake above keeps a listener per address. The SDK's ElectrumClient keeps
  // one handler per method, so each subscription replaced the last and only the
  // newest address ever notified (review N6). The real client, requests answered
  // in place, notifications fed to it as the socket would:
  const { ElectrumClient } = await import("@radiant-core/sdk");
  const client = new ElectrumClient({ endpoint: "wss://example.invalid", reconnect: false });
  const raw = client as unknown as {
    request: (...args: unknown[]) => Promise<unknown>;
    onMessage: (data: string) => void;
  };
  raw.request = async () => null;
  const notify = (hash: string) =>
    raw.onMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "blockchain.scripthash.subscribe",
        params: [hash, "changed"],
      }),
    );
  const watcher = live.perScripthash(client);
  const heard: string[] = [];
  const hashes = ["a1", "a2", "a3"].map((s) => s.repeat(32));
  for (const hash of hashes) await watcher.subscribe(hash, () => heard.push(hash));
  hashes.forEach(notify);
  check("every subscribed script hash notifies", heard.length === 3, `${heard.length} of 3`);
  await watcher.unsubscribe(hashes[0]);
  notify(hashes[0]);
  notify(hashes[1]);
  check(
    "unsubscribing one script hash leaves the others",
    heard.length === 4 && heard[3] === hashes[1],
    `${heard.length} heard`,
  );

  // blockchain.scripthash.unsubscribe only exists from protocol 1.4.2, and the
  // wallet negotiated "1.4", so every unsubscribe was an unknown method.
  const realWs = (globalThis as { WebSocket?: unknown }).WebSocket;
  let asked: unknown = null;
  class VersionSocket {
    readyState = 0;
    listeners: Record<string, ((event: unknown) => void)[]> = {};
    constructor() {
      setTimeout(() => {
        this.readyState = 1;
        this.emit("open", {});
      }, 0);
    }
    addEventListener(type: string, fn: (event: unknown) => void) {
      (this.listeners[type] ??= []).push(fn);
    }
    removeEventListener() {}
    emit(type: string, event: unknown) {
      for (const fn of this.listeners[type] ?? []) fn(event);
    }
    send(payload: string) {
      const message = JSON.parse(payload);
      if (message.method === "server.version") asked = message.params[1];
      setTimeout(
        () => this.emit("message", { data: JSON.stringify({ id: message.id, result: ["Fake", "1.4.2"] }) }),
        0,
      );
    }
    close() {}
  }
  (globalThis as { WebSocket?: unknown }).WebSocket = VersionSocket;
  try {
    const connection = await connect("mainnet", undefined, undefined, {
      candidates: ["wss://fake.invalid"],
    });
    connection.client.close();
  } finally {
    (globalThis as { WebSocket?: unknown }).WebSocket = realWs;
  }
  check(
    "connecting asks for protocol 1.4.2, which has unsubscribe",
    Array.isArray(asked) && (asked as string[]).includes("1.4.2"),
    JSON.stringify(asked),
  );

  // Token outputs arriving at the next fresh address must push too (review T1).
  const real = [0, 1, 2, 3, 4].map((i) => ({ key: wallet.deriveKey(i), used: i === 0, change: 0 }));
  const tokenFake = makeFake();
  const handle3 = await live.watchWalletAddresses(tokenFake as never, real, () => {}, {
    lookahead: 3,
    settleMs: 0,
    includeTokens: true,
  });
  const lookaheadHash = tokenScriptHashesFor(real[1].key.address)[0].hash;
  check(
    "token outputs are watched on the lookahead addresses too",
    handle3.subscribed.includes(lookaheadHash),
  );
  await handle3.dispose();
}

// 14. Block explorer links for a tapped transaction.
{
  const ex = await import("../src/lib/explorer");
  const txid = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const expected = `https://radiantexplorer.com/tx/${txid}`;

  check("builds a /tx/ link", ex.explorerTxUrl(txid) === expected, ex.explorerTxUrl(txid) ?? "null");
  check(
    "normalises an uppercase txid",
    ex.explorerTxUrl(txid.toUpperCase()) === expected,
  );
  check("trims surrounding whitespace", ex.explorerTxUrl(`  ${txid}  `) === expected);
  check("rejects a truncated id", ex.explorerTxUrl("abc123") === null);
  check("rejects non-hex characters", ex.explorerTxUrl("z".repeat(64)) === null);
  check("rejects an empty value", ex.explorerTxUrl("") === null);
  check(
    "always https (the native plugin refuses anything else)",
    (ex.explorerTxUrl(txid) ?? "").startsWith("https://"),
  );

  // Extension only: there is no native plugin, so openTab.ts holds the list of
  // hosts a link may open on, and chrome.tabs.create would go anywhere.
  check("a link it builds is one openTab.ts will open", ex.isAllowedExplorerUrl(expected));
  check(
    "a link on any other host is refused",
    !ex.isAllowedExplorerUrl(`https://example.org/tx/${txid}`) &&
      !ex.isAllowedExplorerUrl(`https://radiantexplorer.com.example.org/tx/${txid}`) &&
      !ex.isAllowedExplorerUrl(`https://radiantexplorer.com@example.org/tx/${txid}`),
  );
  check(
    "anything but https is refused",
    !ex.isAllowedExplorerUrl(`http://radiantexplorer.com/tx/${txid}`) &&
      !ex.isAllowedExplorerUrl("javascript:alert(1)") &&
      !ex.isAllowedExplorerUrl("radiantexplorer.com") &&
      !ex.isAllowedExplorerUrl(""),
  );
  const { openExternalUrl } = await import("../src/lib/openTab");
  const opened = await openExternalUrl(`https://example.org/tx/${txid}`).then(
    () => "opened",
    (e: Error) => e.message,
  );
  check("openTab.ts does not open a link off the list", /allowlisted/.test(opened), opened);
// 15. SPV: header proof of work, chain linkage and merkle inclusion.
//     Fixtures are real mainnet data. The hash choices are the point: Radiant hashes
//     blocks with SHA-512/256 but transaction ids and merkle nodes with SHA-256, so a
//     Bitcoin-shaped verifier rejects every real header while a SHA-512-shaped one
//     accepts forged merkle proofs. Both directions are asserted.
{
  const spv = await import("../src/lib/spv");

  const HEADER_479445 =
    "00000020b6c93e7d8b2aa02876111150c9655762229147b5b0b069013301000000000000" +
    "b032a62207f2cf563300c798a22bacc1d167093ce277afcfae9722ea88b811426a04ee6a" +
    "6076011a2167b6ee";
  const MERKLE_479445 =
    "4211b888ea2297aecfaf77e23c0967d1c1ac2ba298c7003356cff20722a632b0";
  const TXID = "84066739235c82f2f79dbf5e0471e1c1406cbada54e75c6b998ed267acf1f1e7";
  const BRANCH = [
    "66ca055ba5b581bd853f9398672ba2435198067e5d6a1c6855c12ca38a43a9a4",
    "ed45f0c076217cd82b792493388181735ed92e82d45e0e1680c1f2a994b9ed94",
    "fa812148a84ede6b5b94c8731c6899076abe591e4edead88c2880e1d0c49fe18",
    "efc53d9e0714e2088c17d988dfd7fedd423edb04c7af47478c434d80b6899911",
    "8946f954716bb2a9953af537312768547f739e8a11743d587c60f8219e907190",
    "4d14f3f48aeb6dd8fb18fb98e77a48ef8c1b57b9dcd1c574fa8d1975b13085da",
  ];

  const header = spv.parseHeader(HEADER_479445, 479445);
  check(
    "header hashes with SHA-512/256d",
    header.hash === "00000000000000f453716d93ed7880cad423b32446885813fceee3422dcb4cd5",
    header.hash,
  );
  check(
    "header prev/parent decoded",
    header.prev === "00000000000001330169b0b0b5479122625765c95011117628a02a8b7d3ec9b6",
  );
  check("header merkle root decoded", header.merkleRoot === MERKLE_479445);
  check("header bits decoded", header.bits === 0x1a017660, "0x" + header.bits.toString(16));
  check("real header meets its target", header.meetsTarget);

  // Flipping one nonce byte must break the proof, or the check is vacuous.
  const tampered =
    HEADER_479445.slice(0, 152) +
    (HEADER_479445.slice(152, 154) === "00" ? "01" : "00") +
    HEADER_479445.slice(154);
  check(
    "a tampered header fails proof of work",
    spv.parseHeader(tampered, 479445).meetsTarget === false,
  );

  check(
    "target expands the compact bits field",
    spv.targetFromBits(0x1a017660) === 0x017660n * 2n ** 184n,
  );

  const root = await spv.merkleRootFromProof(TXID, BRANCH, 0);
  check("merkle proof reproduces the header root", root === MERKLE_479445, root.slice(0, 24) + "…");

  const corrupted = [...BRANCH];
  corrupted[3] = corrupted[3].replace(/^./, (c) => (c === "0" ? "1" : "0"));
  check(
    "a corrupted merkle branch is rejected",
    (await spv.merkleRootFromProof(TXID, corrupted, 0)) !== MERKLE_479445,
  );

  // The Home summary must not overstate or alarm. Each case is a real state the
  // wallet can be in, and "0 checked" is the one most easily mis-worded.
  check(
    "summary: nothing checked yet",
    spv.describeProofs(null, 3) === "transactions not proven yet",
    spv.describeProofs(null, 3),
  );
  check(
    "summary: no confirmed transactions",
    spv.describeProofs({ checked: 0, proven: 0 }, 0) === "nothing confirmed to prove yet",
    spv.describeProofs({ checked: 0, proven: 0 }, 0),
  );
  check(
    "summary: confirmed rows but none checked",
    spv.describeProofs({ checked: 0, proven: 0 }, 4) === "transactions not proven yet",
    spv.describeProofs({ checked: 0, proven: 0 }, 4),
  );
  check(
    "summary: all proven",
    spv.describeProofs({ checked: 3, proven: 3 }, 3) === "3 of 3 confirmed transactions proven",
    spv.describeProofs({ checked: 3, proven: 3 }, 3),
  );
  check(
    "summary: one transaction is singular",
    spv.describeProofs({ checked: 1, proven: 1 }, 1) === "1 of 1 confirmed transaction proven",
    spv.describeProofs({ checked: 1, proven: 1 }, 1),
  );
  check(
    "summary: a failed proof shows the shortfall",
    spv.describeProofs({ checked: 4, proven: 2 }, 4) === "2 of 4 confirmed transactions proven",
    spv.describeProofs({ checked: 4, proven: 2 }, 4),
  );
  check(
    "summary: bounded work is disclosed",
    spv
      .describeProofs({ checked: 8, proven: 8 }, 20)
      .endsWith("(newest 8 checked)"),
    spv.describeProofs({ checked: 8, proven: 8 }, 20),
  );

  // Which rows to prove. Rows below the checkpoint cannot be proven, so trying
  // counted them as failed proofs and an honest server showed the red warning
  // (review N4); unbound rows must not be proven at all (review N1).
  const top = spv.CHECKPOINT.height;
  const row = (height: number, bound = true) => ({
    txid: height.toString(16).padStart(64, "0"),
    height,
    confirmations: 1,
    direction: "received" as const,
    net: 1n,
    bound,
  });
  const below = row(top - 1);
  const unbound = row(top + 5, false);
  const recent = Array.from({ length: 10 }, (_, i) => row(top + 100 - i));
  // Newest first, as history arrives: a wallet with little recent activity has
  // older rows among its newest confirmed ones.
  const candidates = spv.proofCandidates([row(0), unbound, ...recent.slice(0, 3), below]);
  check("rows below the checkpoint are not proved", !candidates.includes(below));
  check("unbound rows are not proved", !candidates.includes(unbound));
  check("pending rows are not proved", candidates.every((c) => c.height > 0));
  check(
    "at most 8 rows are proved per refresh",
    spv.proofCandidates(recent).length === 8,
    String(spv.proofCandidates(recent).length),
  );

  // The server decided how far the chain check went: it could end the chain one
  // forged header past the checkpoint, or report the checkpoint itself as the
  // tip with nothing checked (review N2). An independent tip anchors it.
  const chain = {
    ok: true,
    tip: top + 20_000,
    tipHash: "00".repeat(32),
    checked: 20_000,
    reason: "",
    merkleRoots: new Map<number, string>(),
  };
  check("a chain within drift of an independent tip stays verified", spv.anchorChain(chain, top + 20_001).ok);
  check(
    "a chain that stops short of an independent tip is not verified",
    !spv.anchorChain({ ...chain, tip: top + 1, checked: 1 }, top + 20_000).ok,
  );
  check(
    "a chain that ends at the checkpoint is not verified",
    !spv.anchorChain({ ...chain, tip: top, checked: 0 }, top + 20_000).ok,
  );
  check("with no independent tip the chain is not verified", !spv.anchorChain(chain, null).ok);

  // A reload between proof runs dropped every ✓ (review N5), and confirmations
  // came from a tip nobody checked (review N2).
  const proven = row(top + 10);
  const moved = row(top + 20);
  const snapshot = {
    tip: top + 30,
    proofs: new Map([
      [proven.txid, { verified: true, reason: "", height: proven.height }],
      [moved.txid, { verified: true, reason: "", height: moved.height - 1 }],
      [unbound.txid, { verified: true, reason: "", height: unbound.height }],
    ]),
  };
  const [again, reorged, stillUnbound] = spv.applySpv([proven, moved, unbound], snapshot);
  check("a reload keeps the proof of a row proven before", again.verified === true);
  check("a proof made at another height is dropped", reorged.verified === undefined);
  check("an unbound row never shows a proof", stillUnbound.verified === undefined);
  check(
    "confirmations count from the verified chain's tip",
    again.confirmations === 21,
    String(again.confirmations),
  );
  check(
    "without a passing chain check no row shows a proof",
    spv.applySpv([{ ...proven, verified: true }], null)[0].verified === undefined,
  );
}

// 15b. The header sync (review Minor): it downloaded every header before checking
//      any (60,480 claimed headers took 235 MB before the first one failed), and
//      nothing capped the tip a server could claim. And targetFromBits ignored
//      the sign bit and the proof-of-work limit.
{
  const spv = await import("../src/lib/spv");
  check("a negative compact target is no target", spv.targetFromBits(0x04923456) === 0n);
  check("a target above the proof-of-work limit is no target", spv.targetFromBits(0x2100ffff) === 0n);
  check("a valid target is unchanged", spv.targetFromBits(0x1d00ffff) === 0xffffn << 208n);

  const CHECKPOINT_HEADER =
    "000000208ab64bb0377b6571acf410a17d84ce5205038ebec5172d368e0000000000000012" +
    "cd904a5c7204cb5c139f74c0e310e72e2d259d073efe11d7512bb21221a70fa922276bb4" +
    "aa011a2d63b58f";
  check(
    "the fixture is the pinned checkpoint",
    spv.parseHeader(CHECKPOINT_HEADER, spv.CHECKPOINT.height).hash === spv.CHECKPOINT.hash,
  );
  /** A server claiming `tip`, whose headers after the checkpoint are garbage. */
  const serving = (tip: number) => {
    const asked: number[] = [];
    const client = {
      request: async (method: string, ...params: number[]) => {
        if (method === "blockchain.headers.subscribe") return { height: tip };
        if (method === "blockchain.block.header") return CHECKPOINT_HEADER;
        if (method === "blockchain.block.headers") {
          asked.push(params[1]);
          // At most three batches, so the old code cannot run away here.
          const count = asked.length > 3 ? 0 : params[1];
          return { count, hex: "00".repeat(80 * count) };
        }
        throw new Error(`not served: ${method}`);
      },
    } as unknown as ElectrumClient;
    return { client, asked };
  };
  const yearLater = (spv.CHECKPOINT.time + 365 * 86_400) * 1000;
  const garbage = serving(spv.CHECKPOINT.height + 3 * 2016);
  const stopped = await spv.syncChain(garbage.client, yearLater);
  check(
    "headers are checked as they arrive: a bad first batch ends the sync",
    !stopped.ok && garbage.asked.length === 1,
    `${garbage.asked.length} batch(es) requested`,
  );
  const runaway = serving(spv.CHECKPOINT.height + 10_000_000);
  const refused = await spv.syncChain(runaway.client, (spv.CHECKPOINT.time + 86_400) * 1000);
  check(
    "a tip beyond what the time since the checkpoint allows is refused unread",
    !refused.ok && runaway.asked.length === 0,
    `${refused.reason} (${runaway.asked.length} batch(es))`,
  );
}

// 16. SPV against the live chain.
{
  const spv = await import("../src/lib/spv");
  const walletLib = await import("../src/lib/wallet");

  const { client } = await walletLib.connect("mainnet");
  try {
    const chain = await spv.syncChain(client);
    check(
      "connects and verifies headers from the pinned checkpoint",
      chain.ok,
      chain.ok ? `${chain.checked} header(s), tip ${chain.tip}` : chain.reason,
    );

    // Review Minor: every check walked from the checkpoint again; the next one
    // starts from the tip this one verified.
    let fetched = 0;
    const counting = {
      request: (method: string, ...params: unknown[]) => {
        if (method === "blockchain.block.headers") fetched += Number(params[1]);
        return client.request(method, ...params);
      },
    } as unknown as ElectrumClient;
    const again = await spv.syncChain(counting);
    check(
      "a second check fetches only the new headers",
      again.ok && fetched <= again.tip - chain.tip && again.merkleRoots.has(chain.tip),
      `${fetched} header(s) fetched, ${again.tip - chain.tip} new`,
    );

    if (chain.ok) {
      const txid = await client.request<string>(
        "blockchain.transaction.id_from_pos",
        chain.tip,
        0,
        false,
      );

      const proof = await spv.verifyTransaction(client, txid, chain.tip, chain.merkleRoots);
      check(
        "live transaction inclusion proof verifies",
        proof.verified,
        proof.reason || txid.slice(0, 16) + "…",
      );

      // A digest that is definitely not in that block.
      const bogus = (txid[0] === "0" ? "1" : "0") + txid.slice(1);
      const badProof = await spv.verifyTransaction(client, bogus, chain.tip, chain.merkleRoots);
      check("a wrong transaction id fails its proof", badProof.verified === false);

      const raw = await client.request<string>("blockchain.transaction.get", txid, false);
      check("txid is the double-SHA-256 of the body", await spv.verifyTxid(raw, txid));
      check(
        "a tampered body no longer matches its txid",
        (await spv.verifyTxid(raw.replace(/^../, "ff"), txid)) === false,
      );
    }
  } finally {
    try {
      client.close();
    } catch {
      /* ignore */
    }
  }
}


}

// 17. User-managed servers: addressing rules, add/remove/hide, safety guards.
//     Starts from empty storage.
{
  storage.__resetForTests();

  const servers = await import("../src/lib/servers");
  const parsedUrl = (raw: string) => {
    const result = servers.parseServerUrl(raw);
    return "url" in result ? result.url : null;
  };
  const parseError = (raw: string) => {
    const result = servers.parseServerUrl(raw);
    return "error" in result ? result.error : "";
  };

  check(
    "a bare host is assumed to be wss://",
    parsedUrl("electrumx.example.org:50022") ===
      "wss://electrumx.example.org:50022",
    String(parsedUrl("electrumx.example.org:50022")),
  );
  check(
    "case, padding and a trailing slash normalise away",
    parsedUrl("  WSS://ElectrumX.Example.ORG:50022/  ") ===
      "wss://electrumx.example.org:50022",
  );
  check(
    "the wss default port normalises away, so duplicates still match",
    parsedUrl("wss://electrumx.example.org:443") === "wss://electrumx.example.org",
  );
  check(
    "bare ws:// is refused (an extension page blocks it as mixed content)",
    parseError("ws://electrumx.example.org:50012").includes("wss://"),
  );
  check("http:// is refused", parseError("http://electrumx.example.org") !== "");
  check("an empty field is refused", parseError("   ") !== "");
  check(
    "a path is refused",
    parseError("wss://host.example.org:50022/electrum") !== "",
  );
  check(
    "credentials are refused",
    parseError("wss://user:pw@host.example.org:50022") !== "",
  );
  check("an out-of-range port is refused", parseError("wss://host.example.org:70000") !== "");
  check("junk is refused", parseError("wss://%%%") !== "");
  // Review Minor: the hint said host names, and the parser took bare IPs.
  check("a bare IPv4 address is refused", parseError("wss://203.0.113.7:50022") !== "");
  check("a bare IPv6 address is refused", parseError("wss://[2001:db8::1]:50022") !== "");

  const curated = servers.SERVERS.mainnet.map((s) => s.url);
  const custom = "wss://electrumx.example.org:50022";
  check(
    "the curated list is the starting point",
    servers.allServers("mainnet").length === curated.length,
    `${servers.allServers("mainnet").length} listed`,
  );

  const added = servers.addCustomServer("mainnet", "electrumx.example.org:50022");
  check(
    "a user-added server is stored, normalised and marked custom",
    added.url === custom && added.custom === true && added.verified === false,
    added.url,
  );
  // Review Minor: a user-added host's operator was its whole host name, so two
  // hosts of one domain counted as two independent opinions.
  check(
    "it is listed with its domain as operator",
    servers.allServers("mainnet").length === curated.length + 1 &&
      servers.findServer("mainnet", custom)?.operator === "example.org",
    String(servers.findServer("mainnet", custom)?.operator),
  );
  check(
    "sibling hosts share an operator; country-code domains keep three labels",
    servers.operatorOf("electrumx2.example.org") === "example.org" &&
      servers.operatorOf("rx.node.example.co.uk") === "example.co.uk",
  );
  check(
    "auto-connect still tries curated verified endpoints first",
    servers.autoCandidates("mainnet")[0] === curated[0] &&
      servers.autoCandidates("mainnet").includes(custom),
    servers.autoCandidates("mainnet").map((u) => u.replace("wss://", "")).join(", "),
  );

  let duplicateRejected = false;
  try {
    servers.addCustomServer("mainnet", "WSS://ELECTRUMX.example.org:50022");
  } catch {
    duplicateRejected = true;
  }
  check("adding the same host again is refused", duplicateRejected);

  let curatedDuplicateRejected = false;
  try {
    servers.addCustomServer("mainnet", curated[0]);
  } catch {
    curatedDuplicateRejected = true;
  }
  check("a curated endpoint cannot be added a second time", curatedDuplicateRejected);

  servers.setCustomServerVerified("mainnet", custom, true);
  check(
    "a passed handshake is remembered",
    servers.findServer("mainnet", custom)?.verified === true,
  );

  servers.removeServer("mainnet", custom);
  check(
    "removing a user-added server deletes it",
    servers.allServers("mainnet").length === curated.length &&
      servers.customServers("mainnet").length === 0,
  );

  servers.removeServer("mainnet", curated[2]);
  check(
    "removing a curated server only hides it",
    servers.allServers("mainnet").length === curated.length - 1 &&
      servers.hiddenServers("mainnet").length === 1 &&
      !servers.autoCandidates("mainnet").includes(curated[2]),
  );

  // Re-adding a hidden curated endpoint as a user server is allowed, but the
  // restored default must not leave an invisible duplicate behind.
  servers.addCustomServer("mainnet", curated[2], { verified: true });
  check(
    "a hidden built-in can be re-added as a user server",
    servers.allServers("mainnet").length === curated.length &&
      servers.findServer("mainnet", curated[2])?.custom === true,
  );

  servers.restoreHiddenServers("mainnet");
  check(
    "built-in servers come back on restore",
    servers.allServers("mainnet").length === curated.length &&
      servers.hiddenServers("mainnet").length === 0,
  );
  check(
    "restoring drops the shadowed duplicate instead of hiding it",
    servers.customServers("mainnet").length === 0 &&
      servers.findServer("mainnet", curated[2])?.custom === undefined,
  );

  servers.setPreferredServer(curated[0]);
  servers.removeServer("mainnet", curated[0]);
  check(
    "removing the active server clears the preference",
    servers.getPreferredServer() === null,
  );
  servers.restoreHiddenServers("mainnet");

  // The last endpoint must survive: a wallet with no server can never connect.
  // Remove down to one dynamically, so adding or retiring curated endpoints never
  // silently turns this into a no-op check again.
  for (const url of curated.slice(1)) servers.removeServer("mainnet", url);
  let lastGuard = "";
  try {
    servers.removeServer("mainnet", curated[0]);
  } catch (e) {
    lastGuard = (e as Error).message;
  }
  check(
    "the last remaining server cannot be removed",
    lastGuard !== "" && servers.allServers("mainnet").length === 1,
    lastGuard || `no error thrown (${servers.allServers("mainnet").length} left)`,
  );
  servers.restoreHiddenServers("mainnet");

  // Storage is not trusted: an injected ws:// entry must be dropped on read.
  storage.setItem(
    "rxd.wallet.customServers.v1",
    JSON.stringify({
      mainnet: [
        { url: "ws://evil.example.org:50012", verified: true },
        { url: "wss://good.example.org:50022", verified: true },
        "junk",
        null,
      ],
    }),
  );
  const revalidated = servers.allServers("mainnet");
  check(
    "stored entries are re-validated on read",
    revalidated.length === curated.length + 1 &&
      revalidated.some((s) => s.url === "wss://good.example.org:50022") &&
      !revalidated.some((s) => s.url.includes("evil")),
    `${revalidated.length} listed`,
  );
  check(
    "a re-validated entry keeps its measured verified flag",
    servers.findServer("mainnet", "wss://good.example.org:50022")?.verified === true,
  );

  // Review Minor: the preferred server was read back without re-validation.
  storage.setItem("rxd.wallet.preferredServer", "ws://plain.example.org:50012");
  check("a stored preferred server is re-validated", servers.getPreferredServer() === null);
  storage.setItem("rxd.wallet.preferredServer", "WSS://ElectrumX.Example.ORG:443");
  check(
    "and read back in its canonical form",
    servers.getPreferredServer() === "wss://electrumx.example.org",
    String(servers.getPreferredServer()),
  );

  // Leave nothing behind for anything that runs after this section.
  storage.__resetForTests();
}

// 18. Background watch list (extension only): the only thing the extension lets
//     the background know. It must contain public data only, and a corrupted
//     entry must never be trusted into a connection.
{
  const watch = await import("../src/lib/watchList");
  const sdk = await import("@radiant-core/sdk");

  // A real mainnet address, because buildWatchList derives scripthashes through the
  // SDK, which validates the base58 checksum.
  const ADDRESS = "18qiat9Kff5niCcincht6efD8HhFfzL1AJ";
  const used = { key: { address: ADDRESS }, used: true } as never;
  const unused = { key: { address: ADDRESS }, used: false } as never;

  const list = watch.buildWatchList("wss://electrumx.radiant4people.com:50022", [
    used,
    unused,
    unused,
    unused,
  ]);
  check("watch list covers used plus a lookahead", list.addresses.length === 4, String(list.addresses.length));
  check(
    "watch list holds scripthashes, not addresses-with-keys",
    // 4 address hashes + the 2 zeroed-ref token hashes of the one address they
    // all are here.
    list.scripthashes.length === 6 &&
      list.scripthashes.every((s) => /^[0-9a-f]{64}$/i.test(s)),
  );
  check(
    "scripthashes match the SDK's derivation",
    list.scripthashes[0] === sdk.addressToScriptHash(ADDRESS, "mainnet"),
    list.scripthashes[0]?.slice(0, 16) + "…",
  );
  check(
    "the watch list carries no secret",
    !JSON.stringify(list).toLowerCase().includes("mnemonic"),
  );

  // Incoming tokens are listed under the zeroed-ref hashes of the watched
  // addresses, the next fresh ones included: a token is as likely as a payment to
  // arrive there. The popup watches those too (liveUpdates includeTokens).
  const hashes = tokenScriptHashesFor(k0.address);
  const fresh = tokenScriptHashesFor(wallet.deriveKey(1).address);
  const tokenList = watch.buildWatchList("wss://electrumx.example.org:50022", [
    { key: k0, used: true, change: 0 },
    { key: wallet.deriveKey(1), used: false, change: 0 },
  ]);
  check(
    "background watch list carries the token hashes",
    tokenList.scripthashes.includes(hashes[0].hash) &&
      tokenList.scripthashes.includes(hashes[1].hash) &&
      tokenList.scripthashes.includes(fresh[0].hash) &&
      tokenList.scripthashes.includes(fresh[1].hash) &&
      tokenList.scripthashes.length === tokenList.addresses.length * 3,
    `${tokenList.scripthashes.length} scripthashes`,
  );

  watch.saveWatchList(list);
  const restored = watch.loadWatchList();
  check(
    "watch list round-trips through storage",
    restored?.endpoint === list.endpoint &&
      restored?.scripthashes.join(",") === list.scripthashes.join(","),
  );

  // Corrupt or hostile entries must be refused, not connected to.
  storage.setItem("rxd.watch.list", "{not json");
  check("malformed watch list rejected", watch.loadWatchList() === null);
  storage.setItem(
    "rxd.watch.list",
    JSON.stringify({ endpoint: "ws://insecure.example", scripthashes: ["00".repeat(32)] }),
  );
  check("non-wss endpoint rejected", watch.loadWatchList() === null);
  storage.setItem(
    "rxd.watch.list",
    JSON.stringify({ endpoint: "wss://ok.example:50022", scripthashes: ["nothex"] }),
  );
  check("non-hex scripthash rejected", watch.loadWatchList() === null);

  watch.clearWatchList();
  check("clearing removes the watch list", watch.loadWatchList() === null);

  check("background watching defaults to on", watch.loadWatchEnabled() === true);
  watch.saveWatchEnabled(false);
  check("watching can be turned off", watch.loadWatchEnabled() === false);
  watch.saveWatchEnabled(true);

  storage.__resetForTests();
}

console.log(`\n${failures === 0 ? "ALL BROWSER-PATH CHECKS PASSED" : failures + " CHECK(S) FAILED"}`);
process.exit(failures === 0 ? 0 : 1);
