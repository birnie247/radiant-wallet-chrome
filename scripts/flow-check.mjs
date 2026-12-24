#!/usr/bin/env node
/**
 * Flow checks: the REAL built extension popup (dist/popup.html) in headless
 * Chrome, driven through the Chrome DevTools Protocol, against fakes installed in
 * the page before the app loads:
 *
 *   • an ElectrumX server: window.WebSocket is replaced, cross-origin fetches
 *     are refused, so nothing leaves the page;
 *   • the extension APIs the popup uses: chrome.storage.local and
 *     chrome.storage.session (whose contents outlive a reload, as the real ones
 *     outlive a popup that closes), chrome.runtime.sendMessage and
 *     chrome.tabs.create, which only record what they were given.
 *
 * The page is served with the Content-Security-Policy the built manifest
 * declares for extension pages, at the popup's size, 400 × 600.
 *
 * This is the Android app's suite (scripts/flow-check.mjs there), kept in its
 * order and with its names so that the two stay comparable. What tests a
 * phone-only feature is left out: `--left-out` lists those scenarios and why.
 * The scenarios the extension adds are at the end of the list.
 *
 * The wallet is the public BIP39 test phrase. These checks cover what the Node
 * checks cannot reach: what a tap does while a payment confirms, what survives a
 * lock, and what a popup that is closed and opened again remembers.
 *
 * Run `npm run build` first. CHROME_PATH picks the browser.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "vite";
import WebSocket from "ws";
import {
  HDWallet,
  addressToScriptHash,
  ftScript,
  nftScript,
  packRef,
  p2pkhScript,
  radiantjs,
  scriptHash,
  zeroRefs,
} from "@radiant-core/sdk";

/** The Android suite's scenarios that are not here, each with the reason. `--left-out` prints them. */
const LEFT_OUT = [
  ["Long biometric prompt (Minor)", "fingerprint unlock and the fingerprint copy of the recovery phrase: the extension has the passphrase only"],
  ["Biometric prompt that pauses the app", "fingerprint unlock and the fingerprint copy of the recovery phrase: the extension has the passphrase only"],
  ["Screenshot toggle (Minor)", "screenshot blocking: a popup cannot block screenshots and has no such switch"],
  ["Screenshot protection fails (Minor)", "screenshot blocking: a popup cannot block screenshots and has no such switch"],
  ["Names check: auto-lock (Review Focus 2)", "auto-lock on leaving the app: the extension has none (\"Names check: lock\" covers the manual lock)"],
  ["Notifications: off by default", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turning it on", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: the permission prompt does not lock the wallet", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: permission refused", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: the permission could not be asked", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: no push address", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: registration not accepted", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turning it off", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turning it off after a restart, never confirmed", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turning it off while the server is away", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: locked while turning it on", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: an unchanged wallet does not register again", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a new used address registers again", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: not more than once a minute", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a failed registration is tried again", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a refused registration is not repeated", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: another address set replaces the registration", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a changed push address is registered at the next unlock", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: no push address at an unlock changes nothing", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: Android could not be asked at an unlock", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: blocked later in Android's settings", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: only the Payments channel blocked later", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: blocked later while the server is away", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a waiting unregister is sent at the next start", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a waiting unregister is sent after a refresh", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turning it on again with the same push address drops a waiting unregister", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turning it on again with another push address keeps a waiting unregister", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turned off twice while the server is away", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: on, and the app stays locked", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a server that never answers delays nothing", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: nothing of it in the console", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turned off while a registration waits for its answer", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: turned off while the unlock asks for the push address", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: locking sends nothing", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: locked while the unlock asks for the push address", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: unlocked again while the first unlock asks for the push address", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: closed while turning it on", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: closed while turning it off, before Google answers", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a push address the server refuses", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: giving the push address up fails", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: closed while turning it off", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: deleting the wallet in Settings", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: deleting the wallet on the Unlock screen", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: deleting the wallet while the server is away", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: closed while deleting the wallet", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: deleting the wallet during a registration", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: deleting the wallet while turning it on", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Notifications: a build without Firebase's settings", "Google push notifications: the extension has none (Settings, Background updates stands in their place)"],
  ["Overlay touches (Minor)", "touch filtering against Android overlays"],
  ["Delete wallet (K2)", "fingerprint unlock and the fingerprint copy of the recovery phrase: the extension has the passphrase only"],
  ["New wallet (K2)", "fingerprint unlock and the fingerprint copy of the recovery phrase: the extension has the passphrase only"],
  ["Biometric unlock (K3)", "fingerprint unlock and the fingerprint copy of the recovery phrase: the extension has the passphrase only"],
  ["Coin-type switch and biometrics (K4)", "fingerprint unlock and the fingerprint copy of the recovery phrase: the extension has the passphrase only"],
  ["Send: an old broadcast that fails late", "needs a lock while a broadcast is unanswered: the review cannot be left while it sends, there is no auto-lock, and a closed popup's request ends with it"],
  ["Send: told while the app is paused", "Android's pause and resume (\"Send: told while the app is hidden\" is kept)"],
  ["Send and token steps: a lock while the record is written", "needs an auto-lock while the review says Sending…, which cannot be left (the extension's own \"the payment record is stored before the broadcast\" holds the write)"],
  ["Send: an old record removed late", "needs a removal that lands after a newer write: chrome.storage answers its calls in order, so it cannot (the Android store's removeIf guards against exactly that)"],
  ["Send and token steps: a record that cannot be read", "the native payment-record plugin's failing read: here the record is read from the in-memory mirror of chrome.storage.local, which cannot fail"],
  ["Send: deleting the wallet as a record is written", "built on the deletion waiting for the notification server, and on the native record store's own clear"],
  ["Scan: address", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: link with an amount", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: a name", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: not a Radiant code", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: a valid code wins in one frame (Review Focus 2)", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: a code after Close (Review Focus 3)", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: lock", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: background with a longer auto-lock (Review Focus 4)", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: torch", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: readable in both themes", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: no scanner", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: permission", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: permission refused for good", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: token Send drops a link's amount", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: permission prompt and auto-lock", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: permission prompt past its limit (C2)", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: return over 60 s after leaving (C2)", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: the limit counts from the prompt (C2)", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan: clock set back after the answer (C2)", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Auto-lock: Android pauses the app", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a pause of a moment", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a pause within the time allowed", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a pause that settles after the page hid", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a pause behind the camera prompt", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a slow answer to the camera prompt", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a trip from behind the camera prompt", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a pause with the biometric prompt open", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a pause as the prompt reaches its limit", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: no biometric prompt while paused", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a return before the page hid", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: away again before the biometric prompt", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Auto-lock: a pause with nothing to lock", "auto-lock on Android's pause and resume: a popup is closed, not paused (see the stay-unlocked scenarios)"],
  ["Scan: Close while the permission is checked", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan from Home", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan from Home does not stick", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan from a page of Settings", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Scan from a token's page", "the QR scanner and its camera prompt: a popup has no scanner"],
  ["Back: one step", "Android's Back button: nothing presses it in a browser"],
  ["Back: after a lock", "Android's Back button: nothing presses it in a browser"],
  ["Back: an open sheet or scanner", "Android's Back button: nothing presses it in a browser"],
  ["Back: while a sheet works", "Android's Back button: nothing presses it in a browser"],
  ["Back: while a payment confirms", "Android's Back button: nothing presses it in a browser"],
  ["Back: while the app is busy", "Android's Back button: nothing presses it in a browser"],
  ["Back: during setup", "Android's Back button: nothing presses it in a browser"],
];

if (process.argv.includes("--left-out")) {
  console.log(`${LEFT_OUT.length} scenarios of the Android suite are left out of this one:\n`);
  for (const [name, reason] of LEFT_OUT) console.log(`  ${name}\n      ${reason}`);
  process.exit(0);
}
/** `--only <text>`: run only the scenarios whose name has that text in it. */
const ONLY = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";

const DIST = path.resolve(process.env.FLOW_DIST ?? "dist");
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
/** Another valid phrase, standing in for a wallet that was deleted earlier. */
const OTHER_MNEMONIC =
  "legal winner thank year wave sausage worth useful legal winner thank yellow";
const PASSPHRASE = "flow check passphrase";
/**
 * The block header this build pins as its SPV checkpoint (height 491896), taken
 * from mainnet. Serving it lets the app's chain check pass at the checkpoint.
 */
const CHECKPOINT_HEIGHT = 491_896;
const CHECKPOINT_HEADER =
  "000000208ab64bb0377b6571acf410a17d84ce5205038ebec5172d368e0000000000000012" +
  "cd904a5c7204cb5c139f74c0e310e72e2d259d073efe11d7512bb21221a70fa922276bb4" +
  "aa011a2d63b58f";

const wallet = HDWallet.fromMnemonic(MNEMONIC, { network: "mainnet" });
const ADDRESS = wallet.deriveKey(0).address;
/** What the line of light says once the chain check has passed at the checkpoint. */
const VERIFIED = "Chain verified to block 491,896";
const DESTINATION = wallet.deriveKey(5).address;
/** Every script hash a scan of the default (512) address set asks about. */
const ADDRESS_SET_512 = [0, 1].flatMap((change) =>
  wallet.deriveRange(0, 60, change).map((key) => addressToScriptHash(key.address)),
);
/** The transaction that put the NFT, holding 0.0001 RXD, on the first address. */
const NFT_REF_TXID = "ef".repeat(32);
const NFT_TX = (() => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({
      prevTxId: "12".repeat(32),
      outputIndex: 0,
      script: radiantjs.Script.empty(),
    }),
  );
  tx.addOutput(
    new radiantjs.Transaction.Output({
      script: radiantjs.Script.fromHex(nftScript(ADDRESS, packRef(NFT_REF_TXID, 0))),
      satoshis: 10_000,
    }),
  );
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
})();
/**
 * The transaction that funded the wallet: 10 RXD to the first address.
 *
 * It is a real transaction body (its txid is the double-SHA-256 of its hex),
 * not a made-up hash, because loadHistory verifies the body against the txid
 * before it builds a row — with a placeholder txid the fake had no activity
 * rows at all, so nothing about a row's rendering could be checked.
 */
const FUNDING_TX = (() => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({
      prevTxId: "34".repeat(32),
      outputIndex: 0,
      script: radiantjs.Script.empty(),
    }),
  );
  tx.addOutput(
    new radiantjs.Transaction.Output({
      script: radiantjs.Script.fromHex(p2pkhScript(ADDRESS)),
      satoshis: 1_000_000_000,
    }),
  );
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
})();

/** The transaction that put 1,000 units of a fungible token on the first address. */
const FT_REF = packRef("fa".repeat(32), 0);
const FT_TX = (() => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({ prevTxId: "13".repeat(32), outputIndex: 0, script: radiantjs.Script.empty() }),
  );
  tx.addOutput(new radiantjs.Transaction.Output({ script: radiantjs.Script.fromHex(ftScript(ADDRESS, FT_REF)), satoshis: 1_000 }));
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
})();

/** Later payments to the first address, for a wallet with a long history. */
const MORE_TXS = Array.from({ length: 29 }, (_, i) => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({
      prevTxId: (i + 1).toString(16).padStart(64, "0"),
      outputIndex: 0,
      script: radiantjs.Script.empty(),
    }),
  );
  tx.addOutput(
    new radiantjs.Transaction.Output({
      script: radiantjs.Script.fromHex(p2pkhScript(ADDRESS)),
      satoshis: (i + 1) * 1_000_000,
    }),
  );
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
});

/**
 * A payment to itself in the checkpoint block. It spends the funding transaction,
 * so every amount in its row can be read and the wallet asks for a proof of it,
 * which the fake server has none of.
 */
const UNPROVEN_TX = (() => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({ prevTxId: FUNDING_TX.txid, outputIndex: 0, script: radiantjs.Script.empty() }),
  );
  tx.addOutput(
    new radiantjs.Transaction.Output({ script: radiantjs.Script.fromHex(p2pkhScript(ADDRESS)), satoshis: 1_000_000_000 }),
  );
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
})();

/** Six addresses of someone else's wallet. */
const PAID = HDWallet.fromMnemonic(OTHER_MNEMONIC, { network: "mainnet" }).deriveRange(0, 6).map((key) => key.address);
/**
 * Payments the wallet sent, oldest first: a token, then RXD to the addresses
 * above, the first of them twice. Each has its change back.
 */
const SENT_TXS = [
  ftScript(PAID[5], packRef("ab".repeat(32), 0)),
  ...[PAID[0], PAID[1], PAID[0], PAID[2], PAID[3], PAID[4], PAID[5]].map((address) => p2pkhScript(address)),
].map((script, i) => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({ prevTxId: FUNDING_TX.txid, outputIndex: 0, script: radiantjs.Script.empty() }),
  );
  for (const [to, satoshis] of [[script, (i + 1) * 1_000_000], [p2pkhScript(ADDRESS), 900_000_000]]) {
    tx.addOutput(new radiantjs.Transaction.Output({ script: radiantjs.Script.fromHex(to), satoshis }));
  }
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
});

/** A payment that never happened: the server made it up, to an address of its own. */
const INVENTED_TO = HDWallet.fromMnemonic(OTHER_MNEMONIC, { network: "mainnet" }).deriveKey(9).address;
const INVENTED_TX = (() => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({ prevTxId: FUNDING_TX.txid, outputIndex: 0, script: radiantjs.Script.empty() }),
  );
  tx.addOutput(
    new radiantjs.Transaction.Output({ script: radiantjs.Script.fromHex(p2pkhScript(INVENTED_TO)), satoshis: 5_000_000 }),
  );
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
})();

/** A payment from someone else, spending the output above, so that its row can be read in full. */
const incomingTx = (address, satoshis) => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({ prevTxId: INVENTED_TX.txid, outputIndex: 0, script: radiantjs.Script.empty() }),
  );
  tx.addOutput(new radiantjs.Transaction.Output({ script: radiantjs.Script.fromHex(p2pkhScript(address)), satoshis }));
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
};
/** The first address of the other address set, m/44'/0'. */
const OTHER_SET_ADDRESS = HDWallet.fromMnemonic(MNEMONIC, { network: "mainnet", coinType: 0 }).deriveKey(0).address;
/** Five payments to the first address, then one to the other address set. */
const INCOMING_TXS = [
  ...[1, 2, 3, 4, 5].map((n) => incomingTx(ADDRESS, n * 100_000)),
  incomingTx(OTHER_SET_ADDRESS, 600_000),
];

/**
 * A payment the wallet sent, with its change, from a payment received so long ago
 * that the server's list, as faked here, does not have it.
 */
const OLD_SPEND_TX = (() => {
  const tx = new radiantjs.Transaction();
  tx.uncheckedAddInput(
    new radiantjs.Transaction.Input({ prevTxId: MORE_TXS[28].txid, outputIndex: 0, script: radiantjs.Script.empty() }),
  );
  for (const [to, satoshis] of [[PAID[0], 10_000_000], [ADDRESS, 18_000_000]]) {
    tx.addOutput(new radiantjs.Transaction.Output({ script: radiantjs.Script.fromHex(p2pkhScript(to)), satoshis }));
  }
  return { hex: tx.uncheckedSerialize(), txid: tx.id };
})();

/** The holder value a lookup source reports for an address. */
const holderKey = (address) =>
  createHash("sha256").update(Buffer.from(p2pkhScript(address), "hex")).digest("hex").slice(0, 22);
/** Fake name-lookup answers: a registered name, and an unregistered one. `owner` is the holder's address. */
const REG = (label, address, { owner, ...extra } = {}) => ({
  name: label,
  available: false,
  resolved: true,
  target: address,
  expires: 1836648000,
  ...(owner && { owner: holderKey(owner) }),
  ...extra,
});
const UNREG = (label) => ({ name: label, available: true, resolved: false });
/** One entry of the explorer's answer to "which names do these addresses hold". */
const OWNED = (label, ownerAddress, target, extra = {}) => ({
  name: label,
  owner: ownerAddress,
  target,
  expires: 1836648000,
  status: "active",
  ...extra,
});

/** What the fake server holds: 10 RXD and one NFT on the first address. */
const CHAIN = {
  walletHash: addressToScriptHash(ADDRESS),
  fundHex: FUNDING_TX.hex,
  nftHash: scriptHash(zeroRefs(nftScript(ADDRESS, "00".repeat(36)))),
  fundTxid: FUNDING_TX.txid,
  more: MORE_TXS,
  unproven: UNPROVEN_TX,
  sent: SENT_TXS,
  invented: INVENTED_TX,
  incoming: INCOMING_TXS,
  oldSpend: OLD_SPEND_TX,
  nftTxid: NFT_TX.txid,
  nftRaw: NFT_TX.hex,
  nftRef: `${NFT_REF_TXID}i0`,
  ft: FT_TX,
  ftHash: scriptHash(zeroRefs(ftScript(ADDRESS, "00".repeat(36)))),
  checkpointHeight: CHECKPOINT_HEIGHT,
  checkpointHeader: CHECKPOINT_HEADER,
  /** When the funding transaction "happened": three days ago, so the row shows a date. */
  fundTime: Math.floor(Date.now() / 1000) - 3 * 86_400,
};

/** Wallet secrets as the remembered unlock holds them. */
const secretsJson = (mnemonic) =>
  JSON.stringify({ mnemonic, network: "mainnet", server: "", label: "Lumen", createdAt: 1 });

/** Runs in the page, before the app's own scripts, on every load. */
function installFakes(chain) {
  // Everything the page writes to its console, as text.
  const consoleLines = [];
  for (const level of ["debug", "error", "info", "log", "warn"]) {
    const write = console[level];
    console[level] = (...args) => {
      consoleLines.push(args.map((arg) => `${arg?.stack ?? arg} ${JSON.stringify(arg)}`).join(" "));
      write.apply(console, args);
    };
  }
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = String(input?.url ?? input);
    if (url.startsWith(location.origin)) return realFetch(input, init);
    window.__fx.fetched.push(url);
    const requestSignal = init?.signal ?? input?.signal;
    /** Answer after nameDelay ms, unless aborted first. `answer` undefined or "down" is no answer. */
    const reply = (answer, signal = requestSignal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
        const timer = setTimeout(() => {
          if (answer === undefined || answer === "down") reject(new TypeError("offline test: " + url));
          else if (typeof answer === "number") resolve(new Response(null, { status: answer }));
          else resolve(new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
        }, window.__fx.nameDelay);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    if (url === "https://rxdexplorer.com/api/wave/owned" && init?.method === "POST") {
      const { addresses } = JSON.parse(init.body);
      window.__fx.ownedRequests.push({ url, addresses });
      const held = addresses.map((address) => window.__fx.owned[address] ?? []);
      return reply(held.includes("down") ? "down" : { names: held.flat() }).then((res) => {
        window.__fx.ownedAnswers++;
        return res;
      });
    }
    const lookup = url.match(/^https:\/\/(rxdexplorer\.com|radiantcore\.org)\/api\/wave\/resolve\/([^/?#]+)$/);
    if (!lookup) return Promise.reject(new TypeError("offline test: " + url));
    const [, host, label] = lookup;
    window.__fx.nameRequests.push(host + "/" + label);
    return reply(window.__fx.names[label]?.[host]);
  };

  // ElectrumX.
  const fx = (window.__fx = {
    consoleLines,
    delay: 5,
    /** Name lookups: label -> { host: JSON body | status number | "down" }. */
    names: {},
    /** Every name lookup made, as "host/label". */
    nameRequests: [],
    /** The URL of every request to another host, answered or not. */
    fetched: [],
    /** Name lookups and owned-names requests are answered this many ms late. */
    nameDelay: 0,
    /** What the explorer says each address holds: address -> entries | "down". */
    owned: {},
    /** Every owned-names request made, as { url, addresses }. */
    ownedRequests: [],
    /** How many of them were answered. */
    ownedAnswers: 0,
    /** Script hashes answered after `slowDelay` instead of `delay`. */
    slowHashes: new Set(),
    slowDelay: 0,
    /**
     * Sockets to the cross-check peers (every server but the default one) open,
     * and answer, this many ms late. Kept across a reload.
     */
    peerDelay: Number(sessionStorage.getItem("flow.peerDelay") ?? 0),
    /** Refuse every connection, as when the computer is offline. */
    failConnect: false,
    /**
     * The chain tip the server reports. Below the checkpoint the app's chain
     * check fails; at the checkpoint it passes. Kept across a reload.
     */
    tip: Number(sessionStorage.getItem("flow.tip") ?? 300_000),
    /** The tip the cross-check peers report, when it is not the server's own. */
    peerTip: null,
    /** The cross-check peers answer nothing. */
    peersDown: false,
    /** Fail every history request, as a server that drops mid-scan does. */
    failHistory: false,
    /**
     * The server drops while the wallet reloads its history, once the scan before
     * it has worked: "list" fails the list of payments, "bodies" the payments.
     * "garbled" is no failure to the SDK, but a list the wallet cannot read.
     */
    dropReload: "",
    /** The txid of the one transaction the server does not hand over. */
    refuseTx: "",
    /** Take a broadcast but lose the answer, as a timed-out request does. */
    loseBroadcastReply: false,
    /** Take a broadcast and never answer it. */
    holdBroadcastReply: false,
    /** A closed socket says so only at `reportCloses`, as when the other end is gone. */
    holdCloses: false,
    heldCloses: [],
    /** What the browser kept of payments that may be out as each broadcast arrived. */
    keptAtBroadcast: [],
    /** A broadcast spends the NFT, so the next scan no longer finds it. */
    spendTokenOnBroadcast: false,
    requests: [],
    /** The txid of every transaction asked for. */
    txAsked: [],
    /** The same, once the answer has reached the page. */
    txAnswered: [],
    /** What was broadcast; "flow.broadcasts" is what the server had before a reload. */
    broadcasts: JSON.parse(sessionStorage.getItem("flow.broadcasts") ?? "[]"),
    sockets: [],
    subscribed: new Set(),
    lastRequestAt: 0,
    /** chrome.tabs.create fails, as when the browser can open no tab. */
    failOpenUrl: false,
    /** The URL of every tab the popup opened. */
    tabs: [],
    /** Every message sent to the background, kept across a reload. */
    get messages() {
      return JSON.parse(sessionStorage.getItem("flow.messages") ?? "[]");
    },
    /** chrome.storage.session.set fails, so no unlock can be remembered. */
    failSessionSet: false,
    /**
     * The server takes requests and answers none until releaseAnswers(), which
     * also ends the hold. Kept across a reload.
     */
    holdAnswers: sessionStorage.getItem("flow.holdAnswers") === "true",
    heldAnswers: [],
    releaseAnswers() {
      sessionStorage.removeItem("flow.holdAnswers");
      fx.holdAnswers = false;
      for (const answer of fx.heldAnswers.splice(0)) answer();
    },
    /** How many writes of the payment record had been answered as each broadcast arrived. */
    writtenAtBroadcast: [],
    /** The client name of every server.version handshake. */
    clientNames: [],
    /** How many times the line of light began its pulse. */
    pulses: 0,
    /** Its last pulse as styled: the name, how often it runs, and its length in seconds. */
    pulseStyle: null,
    /** The page's data-theme when there first was anything to paint. */
    themeAtFirstPaint: undefined,
    /** Content-Security-Policy violations on this page. */
    cspViolations: [],
  });
  const firstPaint = new MutationObserver(() => {
    if (!document.body) return;
    firstPaint.disconnect();
    fx.themeAtFirstPaint = document.documentElement.getAttribute("data-theme");
  });
  firstPaint.observe(document, { childList: true, subtree: true });
  const history = { [chain.walletHash]: [{ tx_hash: chain.fundTxid, height: 100 }] };
  /** From the next scan on, this script hash has been used. */
  fx.useHash = (hash) => (history[hash] = history[chain.walletHash]);
  /** From the next scan on, the first address has this many later payments. */
  fx.addPayments = (count) =>
    history[chain.walletHash].push(...chain.more.slice(0, count).map(({ txid }, i) => ({ tx_hash: txid, height: 101 + i })));
  /**
   * From the next scan on, the wallet has sent the first `count` of its payments,
   * all in the checkpoint block: newest first, as rows of one block keep the
   * server's order.
   */
  fx.addSent = (count) =>
    history[chain.walletHash].push(...chain.sent.slice(0, count).reverse().map(({ txid }) => ({ tx_hash: txid, height: chain.checkpointHeight })));
  /** From the next scan on, the server lists the payment it made up, as waiting for its first block. */
  fx.addInvented = () => history[chain.walletHash].push({ tx_hash: chain.invented.txid, height: 0 });
  /** From the next scan on, the first address has a payment the server cannot prove. */
  fx.addUnproven = () => history[chain.walletHash].push({ tx_hash: chain.unproven.txid, height: chain.checkpointHeight });
  /** From the next scan on, the server lists this transaction at `height`, 0 being no block yet. */
  fx.listTx = (txid, height, hash = chain.walletHash) => {
    const rows = (history[hash] ??= []);
    const listed = rows.find((row) => row.tx_hash === txid);
    if (listed) listed.height = height;
    else rows.push({ tx_hash: txid, height });
  };
  /** From the next scan on, 0.5 RXD is waiting for its first block. */
  fx.addPending = () =>
    unspent[chain.walletHash].push({ tx_hash: "56".repeat(32), tx_pos: 0, value: 50_000_000, height: 0 });
  /** From the next scan on, an ordinary output of the first address carries a token. */
  fx.addTokenOutput = () =>
    unspent[chain.walletHash].push({ tx_hash: "57".repeat(32), tx_pos: 0, value: 1_000, height: 100, refs: [{ ref: chain.nftRef, type: "single" }] });
  /** From the next scan on, the first address holds 1,000 units of a fungible token as well. */
  fx.addFt = () => (unspent[chain.ftHash] = [{ tx_hash: chain.ft.txid, tx_pos: 0, value: 1_000, height: 100 }]);
  /** From the next scan on, the NFT is gone. */
  fx.dropNft = () => delete unspent[chain.nftHash];
  /** From the next scan on, no address has been used yet. */
  fx.dropHistory = () => Object.keys(history).forEach((hash) => delete history[hash]);
  /** From the next scan on, there is no RXD to pay a fee with. */
  fx.dropRxd = () => delete unspent[chain.walletHash];
  /** From the next scan on, it is gone. */
  fx.dropFt = () => delete unspent[chain.ftHash];
  const unspent = {
    [chain.walletHash]: [{ tx_hash: chain.fundTxid, tx_pos: 0, value: 1_000_000_000, height: 100 }],
    [chain.nftHash]: [
      {
        tx_hash: chain.nftTxid,
        tx_pos: 0,
        value: 10_000,
        height: 100,
        refs: [{ ref: chain.nftRef, type: "single" }],
      },
    ],
  };
  /** The txid of a raw transaction: double SHA-256, byte-reversed. */
  const txidOf = async (hex) => {
    const bytes = new Uint8Array(hex.match(/../g).map((b) => parseInt(b, 16)));
    const once = await crypto.subtle.digest("SHA-256", bytes);
    const twice = new Uint8Array(await crypto.subtle.digest("SHA-256", once));
    return [...twice.reverse()].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  // The app checks a proof against the real checkpoint header, and no made-up
  // payment hashes to its merkle root. So the hash itself is faked, for this one
  // sibling only: a pair ending in it hashes to that root. The app's own code
  // still asks for the proof, folds it and compares the result.
  const PROOF_SIBLING = "77";
  const HALFWAY = 0x78;
  const allBytes = (bytes, value) => bytes.every((b) => b === value);
  const realDigest = crypto.subtle.digest.bind(crypto.subtle);
  crypto.subtle.digest = async (algorithm, data) => {
    const bytes = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);
    if (bytes.length === 64 && allBytes(bytes.subarray(32), parseInt(PROOF_SIBLING, 16))) return new Uint8Array(32).fill(HALFWAY).buffer;
    if (bytes.length === 32 && allBytes(bytes, HALFWAY)) {
      return new Uint8Array(chain.checkpointHeader.slice(72, 136).match(/../g).map((b) => parseInt(b, 16))).buffer;
    }
    return realDigest(algorithm, data);
  };
  /** An 80-byte header hex string with `time` (unix seconds) at byte 68. */
  const headerWithTime = (time) => {
    const h = new Uint8Array(80);
    h[68] = time & 0xff;
    h[69] = (time >> 8) & 0xff;
    h[70] = (time >> 16) & 0xff;
    h[71] = (time >>> 24) & 0xff;
    return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const answer = async (method, params, peer) => {
    switch (method) {
      case "server.version":
        fx.clientNames.push(params[0]);
        return ["FakeX 1.0", "1.4"];
      case "blockchain.headers.subscribe":
        if (peer && fx.peersDown) throw { code: 1, message: "peer is down" };
        return { height: (peer && fx.peerTip) || fx.tip, hex: "00".repeat(80) };
      case "blockchain.block.header":
        if (params[0] === chain.checkpointHeight) return chain.checkpointHeader;
        // Any other height: an 80-byte header whose time field (byte 68) is
        // chain.fundTime — loadHistory reads the block time from it, so the
        // activity row has a date to show.
        return headerWithTime(chain.fundTime);
      case "blockchain.scripthash.get_history":
        if (fx.failHistory) throw { code: 1, message: "server dropped the request" };
        if (fx.dropReload === "list" && fx.scanned) throw { code: 1, message: "server dropped the request" };
        if (fx.dropReload === "garbled" && fx.scanned) return { garbled: true };
        return history[params[0]] ?? [];
      case "blockchain.scripthash.listunspent":
        if (params[0] === chain.walletHash) fx.scanned = true; // a scan's last question
        return unspent[params[0]] ?? [];
      case "blockchain.scripthash.subscribe":
        fx.subscribed.add(params[0]);
        return history[params[0]] ? "status" : null;
      case "blockchain.scripthash.unsubscribe":
        return true;
      case "blockchain.transaction.broadcast":
        fx.broadcasts.push(params[0]);
        fx.keptAtBroadcast.push(window.__record.kept());
        fx.writtenAtBroadcast.push(window.__record.written);
        if (fx.holdBroadcastReply) return new Promise(() => {});
        if (fx.spendTokenOnBroadcast) delete unspent[chain.nftHash];
        if (fx.loseBroadcastReply) throw { code: 1, message: "request timed out" };
        return txidOf(params[0]);
      case "blockchain.transaction.get": {
        fx.txAsked.push(params[0]);
        if (fx.dropReload === "bodies") throw { code: 1, message: "server dropped the request" };
        if (params[0] === fx.refuseTx) throw { code: 1, message: "server dropped the request" };
        if (params[0] === chain.fundTxid) return chain.fundHex;
        if (params[0] === chain.nftTxid) return chain.nftRaw;
        if (params[0] === chain.ft.txid) return chain.ft.hex;
        const later = [...chain.more, ...chain.sent, ...chain.incoming, chain.oldSpend, chain.invented, chain.unproven].find((tx) => tx.txid === params[0]);
        if (later) return later.hex;
        for (const hex of fx.broadcasts) if ((await txidOf(hex)) === params[0]) return hex;
        throw {
          code: 2,
          message:
            "daemon error: DaemonError({'code': -5, 'message': 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.'})",
        };
      }
      case "blockchain.transaction.get_merkle":
        if (!chain.sent.some((tx) => tx.txid === params[0])) throw { code: 1, message: "no proof in the fake" };
        return { merkle: [PROOF_SIBLING.repeat(32)], pos: 0 };
      default:
        throw { code: -32601, message: "not in the fake: " + method };
    }
  };
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.peer = url !== "wss://rxdexplorer.com";
      this.readyState = 0;
      this.listeners = {};
      fx.sockets.push(this);
      setTimeout(() => {
        if (fx.failConnect) {
          this.readyState = 3;
          this.emit("error", {});
          this.emit("close", {});
          return;
        }
        this.readyState = 1;
        this.emit("open", {});
      }, 5 + (this.peer ? fx.peerDelay : 0));
    }
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }
    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
    }
    emit(type, event) {
      for (const fn of this.listeners[type] ?? []) fn(event);
    }
    send(payload) {
      if (this.readyState !== 1) throw new Error("socket not open");
      const { id, method, params = [] } = JSON.parse(payload);
      fx.requests.push(method);
      fx.lastRequestAt = performance.now();
      Promise.resolve()
        .then(() => answer(method, params, this.peer))
        .then(
          (result) => ({ id, result }),
          (error) => ({ id, error }),
        )
        .then((reply) => {
          const answer = () =>
            setTimeout(
              () => {
                if (this.readyState !== 1) return;
                this.emit("message", { data: JSON.stringify(reply) });
                if (method === "blockchain.transaction.get") fx.txAnswered.push(params[0]);
              },
              (fx.slowHashes.has(params[0]) ? fx.slowDelay : fx.delay) + (this.peer ? fx.peerDelay : 0),
            );
          if (fx.holdAnswers) fx.heldAnswers.push(answer);
          else answer();
        });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const report = () => this.emit("close", {});
      if (fx.holdCloses) fx.heldCloses.push(report);
      else setTimeout(report, 0);
    }
  }
  Object.assign(FakeSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket = FakeSocket;
  /**
   * A server push for everything the app subscribed to. All of them, because
   * the SDK keeps only the handler of its latest subscription.
   */
  fx.serverPush = () => {
    for (const hash of fx.subscribed) {
      const data = JSON.stringify({
        jsonrpc: "2.0",
        method: "blockchain.scripthash.subscribe",
        params: [hash, "changed"],
      });
      for (const s of fx.sockets) if (s.readyState === 1) s.emit("message", { data });
    }
  };
  document.addEventListener("animationstart", (e) => {
    if (e.animationName !== "beam-pulse") return;
    fx.pulses++;
    const style = getComputedStyle(e.target);
    fx.pulseStyle = [style.animationName, style.animationIterationCount, parseFloat(style.animationDuration)];
  });
  document.addEventListener("securitypolicyviolation", (e) =>
    fx.cspViolations.push(`${e.effectiveDirective} ${e.blockedURI} at ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`),
  );
  fx.count = (method) => fx.requests.filter((m) => m === method).length;
  fx.reportCloses = () => fx.heldCloses.splice(0).forEach((report) => report());
  fx.openSockets = () => fx.sockets.filter((s) => s.readyState === 1).length;

  // The extension's APIs. What chrome.storage holds is kept in the page's own
  // sessionStorage, one JSON value a key, so that it outlives a reload as the
  // real storage outlives a popup that closes: "flow.local:<key>" for
  // chrome.storage.local and "flow.session:<key>" for chrome.storage.session.
  const LOCAL = "flow.local:";
  const SESSION = "flow.session:";
  const keysOf = (prefix) =>
    Object.keys(sessionStorage)
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  const read = (prefix, key) => {
    const raw = sessionStorage.getItem(prefix + key);
    return raw === null ? undefined : JSON.parse(raw);
  };
  const changeListeners = [];
  /**
   * Change one area now: `entries` is key -> value, undefined to remove. Like
   * Chrome, tell the listeners a moment later, in order, and then answer.
   */
  const change = (prefix, areaName, entries) => {
    const changes = {};
    for (const [key, value] of Object.entries(entries)) {
      const oldValue = read(prefix, key);
      if (value === undefined) {
        if (oldValue === undefined) continue;
        sessionStorage.removeItem(prefix + key);
        changes[key] = { oldValue };
      } else {
        sessionStorage.setItem(prefix + key, JSON.stringify(value));
        changes[key] = { oldValue, newValue: value };
      }
    }
    // After a wipe the page that is going away must write nothing more.
    if (fx.frozen) return new Promise(() => {});
    return new Promise((resolve) =>
      setTimeout(() => {
        if (Object.keys(changes).length > 0) for (const listener of changeListeners) listener(changes, areaName);
        resolve();
      }, 0),
    );
  };
  // The payment record: the entries of chrome.storage.local that
  // src/lib/paymentRecordStore.ts keeps. A held call has not touched the storage yet.
  const RECORD_PREFIX = "rxd.wallet.unsettled.";
  const heldRecordCalls = [];
  const recordEntries = () =>
    Object.fromEntries(keysOf(LOCAL).filter((key) => key.startsWith(RECORD_PREFIX)).map((key) => [key, read(LOCAL, key)]));
  const record = (window.__record = {
    get file() {
      return recordEntries();
    },
    /** Replace every entry, as storage left by an earlier popup. */
    set file(entries) {
      const gone = Object.fromEntries(Object.keys(recordEntries()).map((key) => [key, undefined]));
      void change(LOCAL, "local", { ...gone, ...entries });
    },
    /** Writes of this kind ("set", or "removeIf" for a removal) wait for release(), which also ends the hold. */
    hold: "",
    /** How many calls wait. */
    get held() {
      return heldRecordCalls.length;
    },
    release() {
      record.hold = "";
      for (const release of heldRecordCalls.splice(0)) release();
    },
    /** Writes of this kind fail, as when the storage is full. */
    fail: "",
    /** How many writes of an entry chrome.storage.local has answered. */
    written: 0,
    /** Everything kept of payments that may be out. Any in localStorage is marked: none belongs there. */
    kept: () =>
      [
        ...Object.entries(recordEntries()).map(([key, value]) => `${key}=${value}`),
        ...Object.keys(localStorage)
          .filter((key) => key.includes("unsettled"))
          .map((key) => `localStorage ${key}=${localStorage.getItem(key)}`),
      ].join(),
  });
  /** A call that changes the payment record: held, or failed, before it touches the storage. */
  const recordCall = async (method, areaName, keys) => {
    if (areaName !== "local" || !keys.some((key) => key.startsWith(RECORD_PREFIX))) return false;
    if (record.hold === method) await new Promise((resolve) => heldRecordCalls.push(resolve));
    if (record.fail === method) throw new Error("Could not write the payment record");
    return true;
  };
  const storageArea = (prefix, areaName) => {
    // Chrome answers the calls on one area in the order they were made, so a
    // call that waits holds back those made after it.
    let last = Promise.resolve();
    const inTurn = (call) => {
      const answer = last.then(call);
      last = answer.catch(() => {});
      return answer;
    };
    const calls = {
      get: async (keys) => {
        const wanted =
          keys === null || keys === undefined
            ? keysOf(prefix)
            : typeof keys === "string"
              ? [keys]
              : Array.isArray(keys)
                ? keys
                : Object.keys(keys);
        const found = {};
        for (const key of wanted) {
          const value = read(prefix, key);
          if (value !== undefined) found[key] = value;
        }
        return found;
      },
      set: async (items) => {
        if (areaName === "session" && fx.failSessionSet) throw new Error("Could not write to the session storage");
        const ofRecord = await recordCall("set", areaName, Object.keys(items));
        await change(prefix, areaName, items);
        if (ofRecord) record.written++;
      },
      remove: async (keys) => {
        const list = [].concat(keys);
        await recordCall("removeIf", areaName, list);
        await change(prefix, areaName, Object.fromEntries(list.map((key) => [key, undefined])));
      },
      clear: async () => {
        await change(prefix, areaName, Object.fromEntries(keysOf(prefix).map((key) => [key, undefined])));
      },
    };
    return Object.fromEntries(Object.entries(calls).map(([name, call]) => [name, (...args) => inTurn(() => call(...args))]));
  };
  const chromeApis = {
    storage: {
      local: storageArea(LOCAL, "local"),
      session: storageArea(SESSION, "session"),
      onChanged: { addListener: (listener) => void changeListeners.push(listener) },
    },
    runtime: {
      id: "flow-check",
      // The background is not here: what it would be told is recorded, and outlives a reload.
      sendMessage: async (message) => {
        sessionStorage.setItem("flow.messages", JSON.stringify([...fx.messages, message]));
      },
    },
    tabs: {
      create: async ({ url }) => {
        if (fx.failOpenUrl) throw new Error("No tab could be opened");
        fx.tabs.push(url);
        return { url };
      },
    },
  };
  // Chrome gives every page a `chrome` object of its own; only what is faked is put on it.
  if (window.chrome) Object.assign(window.chrome, chromeApis);
  else window.chrome = chromeApis;
  /**
   * chrome.storage.local as the checks read and write it, with the shape of the
   * localStorage the Android suite uses. A write is told to the app like any other.
   */
  window.__store = {
    getItem: (key) => read(LOCAL, key) ?? null,
    setItem: (key, value) => void change(LOCAL, "local", { [key]: String(value) }),
    removeItem: (key) => void change(LOCAL, "local", { [key]: undefined }),
    keys: () => keysOf(LOCAL),
    values: () => keysOf(LOCAL).map((key) => read(LOCAL, key)),
  };
  /** chrome.storage.session, the same way. */
  window.__session = {
    getItem: (key) => read(SESSION, key) ?? null,
    setItem: (key, value) => void change(SESSION, "session", { [key]: value }),
    keys: () => keysOf(SESSION),
  };
  // Page visibility, which the names check and a payment's notice watch; headless Chrome stays visible.
  let visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => visibility === "hidden" });
  fx.setVisible = (visible) => {
    visibility = visible ? "visible" : "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
  };

  // A small driver for the checks. Later matches win, so a button in an open
  // sheet beats one with the same label on the screen behind it.
  const ownText = (el) =>
    [...el.childNodes]
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent)
      .join("")
      .trim();
  window.__ui = {
    // textContent, not innerText: CSS uppercases some labels on screen.
    has: (text) => document.body?.textContent.includes(text) ?? false,
    click(label) {
      const button = [...document.querySelectorAll("button")]
        .filter(
          (b) =>
            ownText(b) === label ||
            b.textContent.trim() === label ||
            b.getAttribute("aria-label") === label,
        )
        .pop();
      if (!button) throw new Error(`no button "${label}"`);
      if (button.disabled) throw new Error(`button "${label}" is disabled`);
      button.click();
      return true;
    },
    fill(label, value) {
      const field = [...document.querySelectorAll(".field")]
        .filter((f) => f.querySelector("label")?.textContent.trim() === label)
        .pop();
      const input = field?.querySelector("input, textarea");
      if (!input) throw new Error(`no field "${label}"`);
      const proto =
        input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    tapBackdrop() {
      const backdrop = document.querySelector(".sheet-backdrop");
      if (!backdrop) throw new Error("no sheet is open");
      backdrop.click();
      return true;
    },
  };
}

// ------------------------------------------------------------- harness ---

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, what, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

let checks = 0;
let failures = 0;
function check(label, ok, detail = "") {
  checks++;
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  " + detail : ""}`);
  if (!ok) failures++;
}

/** Start Chrome and return a DevTools connection to its page. */
async function openBrowser() {
  const browser = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!browser) throw new Error("No Chrome/Edge found. Set CHROME_PATH.");
  const profile = mkdtempSync(path.join(tmpdir(), "lumen-ext-flow-"));
  const chrome = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--disable-extensions",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = path.join(profile, "DevToolsActivePort");
  const port = await waitFor(
    () => existsSync(portFile) && readFileSync(portFile, "utf8").split("\n")[0],
    "Chrome to start",
    20_000,
  );
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const socket = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") {
      const details = message.params.exceptionDetails;
      console.log(`       page error: ${(details.exception?.description ?? details.text).split("\n")[0]}`);
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const close = async () => {
    socket.close();
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill();
    await Promise.race([exited, sleep(5_000)]);
    // Chrome's helper processes can still be writing the profile after the main
    // one has exited. A leftover temp folder must not fail a run whose checks passed.
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (e) {
      console.warn(`could not remove ${profile}: ${e.code ?? e.message}`);
    }
  };
  return { send, close };
}

if (!existsSync(path.join(DIST, "popup.html"))) {
  console.error("dist/popup.html missing — run `npm run build` first.");
  process.exit(1);
}

/** The policy Chrome applies to the popup: the one the built manifest declares for extension pages. */
const CSP = JSON.parse(readFileSync(path.join(DIST, "manifest.json"), "utf8")).content_security_policy?.extension_pages;
if (!CSP) {
  console.error("the built manifest declares no content_security_policy.extension_pages");
  process.exit(1);
}

/** What the server sends instead of a file: [a pattern for its path, the text to send for the real one]. */
let replaced = [];
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const full = path.join(DIST, url.pathname === "/" ? "/popup.html" : url.pathname);
    if (!full.startsWith(DIST)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    let data = await readFile(full);
    for (const [path, instead] of replaced) if (path.test(url.pathname)) data = instead(data.toString());
    res.writeHead(200, {
      "content-type": MIME[path.extname(full)] ?? "application/octet-stream",
      "content-security-policy": CSP,
    });
    res.end(data);
  } catch {
    res.writeHead(404).end("not found");
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const APP_URL = `http://127.0.0.1:${server.address().port}/popup.html`;

const page = await openBrowser();

/** The size of the popup, which is the only size the extension is ever drawn at. */
const POPUP = { width: 400, height: 600 };
const popupSize = () => page.send("Emulation.setDeviceMetricsOverride", { ...POPUP, deviceScaleFactor: 1, mobile: false });

async function evaluate(expression) {
  const { result, exceptionDetails } = await page.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) {
    throw new Error((exceptionDetails.exception?.description ?? exceptionDetails.text).split("\n")[0]);
  }
  return result.value;
}

/** Wait until `expression` is truthy in the page (it may be reloading meanwhile). */
const until = (expression, what, timeoutMs = 20_000) =>
  waitFor(() => evaluate(expression).catch(() => false), what, timeoutMs);

const ui = (call) => evaluate(`window.__ui.${call}`);

/**
 * Empty the browser: both storages of the page, which hold the fake
 * chrome.storage too. Then run `setup`; the page that is about to go writes
 * nothing more.
 */
const wipe = (setup = "") => evaluate(`localStorage.clear(); sessionStorage.clear(); ${setup}; __fx.frozen = true; true`);
const q = JSON.stringify;

/**
 * Wipe the browser, run `setup` on the empty browser, then restore the test
 * wallet. `offline` cuts the server off just before the last step; `advanced`
 * fills the restore screen's BIP39 passphrase and account fields.
 */
async function restoreWallet(setup = "", { mnemonic = MNEMONIC, offline = false, advanced = null } = {}) {
  await page.send("Page.navigate", { url: APP_URL });
  await until(`document.readyState === "complete" && !!window.__ui`, "the app to load");
  await wipe(setup);
  await page.send("Page.reload");
  await until(`__ui.has("Restore from recovery phrase")`, "the welcome screen");
  await ui(`click("Restore from recovery phrase")`);
  await until(`!!document.querySelector("textarea")`, "the restore screen");
  await ui(`fill("Recovery phrase", ${q(mnemonic)})`);
  if (advanced) {
    await ui(`click("BIP39 passphrase or account…")`);
    await ui(`fill("BIP39 passphrase", ${q(advanced.bip39Passphrase)})`);
    await ui(`fill("Account", ${q(String(advanced.account))})`);
  }
  await ui(`click("Continue")`);
  await until(`__ui.has("Protect this wallet")`, "the passphrase step");
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  if (offline) await evaluate(`__fx.failConnect = true; true`);
  await ui(`click("Restore wallet")`);
  if (!offline) await until(`__ui.has("Total balance")`, "the home screen");
}

// How the scenarios get around, so that a button that moves changes one place.

/** Press a place in the bottom bar: home, tokens, activity or settings. */
const tab = (name) =>
  evaluate(`(() => {
    const place = document.querySelector('[data-tab="${name}"]');
    if (!place) throw new Error("no ${name} in the bar");
    place.click();
    return true;
  })()`);

/** To the list of Settings. */
async function openSettings() {
  await tab("settings");
  await until(`!!document.querySelector("[data-page]")`, "the list of settings");
}

/** To a page of Settings, by its data-page. */
async function openSettingsPage(name) {
  await openSettings();
  await evaluate(`document.querySelector('[data-page="${name}"]').click(); true`);
  await until(`!document.querySelector("[data-page]") && !!document.querySelector(".settings-page")`, `the ${name} page`);
}

/** From Home to the Send screen. */
async function openSend() {
  await ui(`click("Send")`);
  await until(`__ui.has("Send RXD")`, "the send screen");
}

async function openReceive() {
  await ui(`click("Receive")`);
  await until(`__ui.has("Receive RXD") && !!document.querySelector(".qr-wrap img")`, "the receive screen");
}

/** Home by the bar, or by the Back button of a screen without one. */
async function backHome() {
  if (await evaluate(`!!document.querySelector(".tabbar")`)) await tab("home");
  else await goBack();
  await until(`__ui.has("Total balance")`, "the home screen");
}

/** To the token list. */
async function openTokens() {
  await tab("tokens");
  await until(`!!document.querySelector(".token-row")`, "the token list");
}

/** To a token's Send screen: the first, which is the NFT, or the one in that row. */
async function openTokenSendForm(row = 0) {
  await openTokens();
  await evaluate(`document.querySelectorAll(".token-row")[${row}].click(); true`);
  await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith("Send ")).click(); true`);
  await until(`document.querySelector(".topbar h1")?.textContent === "Send token"`, "the token send screen");
}

/** What the line of light says on Home: beside the line, or over the notice of a failed check. */
const lineSays = `(document.querySelector(".beam-words") ?? document.querySelector(".notice.warn strong"))?.textContent`;

/** From Home, open the sheet behind those words. */
async function openProof() {
  await evaluate(`(document.querySelector(".beam-words") ?? document.querySelector(".notice-links button")).click(); true`);
  await until(`!!document.querySelector(".proof-rows")`, "the sheet behind the line's words");
}

/** Press the Back arrow on screen. */
const goBack = () =>
  evaluate(`(() => {
    const back = document.querySelector('button[aria-label="Back"]');
    if (!back || back.disabled) throw new Error("no back button to press");
    back.click();
    return true;
  })()`);

/** From step one of Send, or of token Send, to step two. */
async function sendNext() {
  await ui(`click("Next")`);
  await until(`document.querySelector("ol.steps")?.getAttribute("aria-label") === "Step 2 of 3"`, "the amount step");
}

/** From step one of Send: type an amount for a first recipient, and come back. */
async function typeAmountFirst(amount) {
  await ui(`fill("To", ${q(ADDRESS)})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", ${q(amount)})`);
  await goBack();
}

// Only the press: what each scenario waits for afterwards is part of what it checks.
const reviewPayment = () => ui(`click("Review transaction")`);
const reviewTransfer = () => ui(`click("Review transfer")`);

/** An expression for the element holding the controls of the Settings page with this title, while it is open. */
const settingsControls = (title) =>
  `(document.querySelector(".topbar h1")?.textContent === ${q(title)} ? document.querySelector(".settings-page .content") : null)`;

/** Open the Settings page with this title; the expression for its controls. */
async function settingsSection(title) {
  await openSettingsPage(title.toLowerCase());
  return settingsControls(title);
}

/** The titles in the list of Settings, in order. */
const settingsTitles = () =>
  evaluate(`[...document.querySelectorAll("[data-page] .title")].map((t) => t.textContent)`);

/** The labels of Home's action buttons, in order, without their glyphs. */
const homeActions = () =>
  evaluate(`[...document.querySelectorAll(".actions .action")].map((b) => b.textContent.replace(/^\\S(?=[A-Z])/, "").trim())`);

/** The places in the bar, in order; empty without a bar. */
const barPlaces = () => evaluate(`[...document.querySelectorAll("nav.tabbar[aria-label=Main] [data-tab]")].map((b) => b.dataset.tab).join()`);
const ALL_PLACES = "home,tokens,activity,settings";

// ----------------------------------------------------------- scenarios ---

/** Press a review's Cancel and Back arrow; says of each whether it was off. */
const pressWaysOut = `(() => {
  const ways = [...document.querySelectorAll("button")].filter((b) => b.textContent === "Cancel" || b.getAttribute("aria-label") === "Back");
  ways.forEach((b) => b.click());
  return ways.map((b) => b.disabled).join();
})()`;

/** Of the controls that are off, how many there are and which do not look it. */
const offControls = async () => {
  await sleep(200); // a button fades
  return evaluate(`(() => {
    const off = [...document.querySelectorAll("button:disabled, input:disabled")];
    const name = (b) => b.getAttribute("aria-label") ?? (b.textContent || b.placeholder);
    return off.map(name).join() + " / " + off.filter((b) => getComputedStyle(b).opacity !== "0.45").map(name).join();
  })()`);
};

// M2: the review used to close on a tap while the payment confirmed, and the
// payment still went out.
async function leavingWhilePaymentConfirms() {
  await restoreWallet();
  await openSend();
  await ui(`fill("To", ${q(DESTINATION)})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await evaluate(`__fx.delay = 600; true`);
  await ui(`click("Confirm & send")`);
  await sleep(30);
  const pressed = await evaluate(pressWaysOut);
  check("while a payment confirms, Cancel and the Back arrow are off", pressed === "true,true", pressed);
  check(
    "and pressing them leaves the review open",
    await evaluate(`__ui.has("Confirm payment") && __ui.has("Sending…")`),
  );
  const off = await offControls();
  check("the arrow, the passphrase field and both buttons look off", off === "Back,Re-enter to authorise this payment,Cancel,Sending… / ", off);
  await until(`__ui.has("Transaction broadcast")`, "the payment to go out");
  check("the payment goes out once", (await evaluate(`__fx.broadcasts.length`)) === 1);
}

async function leavingWhileTokenTransferConfirms() {
  await restoreWallet();
  await openTokenSendForm();
  await ui(`fill("To", ${q(DESTINATION)})`);
  await sendNext();
  await reviewTransfer();
  await until(`__ui.has("Confirm token transfer")`, "the token review");
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await evaluate(`__fx.delay = 600; true`);
  await ui(`click("Confirm & send")`);
  await sleep(30);
  const pressed = await evaluate(pressWaysOut);
  check("while a token transfer confirms, Cancel and the Back arrow are off", pressed === "true,true", pressed);
  check(
    "and pressing them leaves the review open",
    await evaluate(`__ui.has("Confirm token transfer") && __ui.has("Sending…")`),
  );
  await until(`__ui.has("Token transaction broadcast")`, "the transfer to go out");
  check("the transfer goes out once", (await evaluate(`__fx.broadcasts.length`)) === 1);
}

// Minor: a broadcast whose answer was lost may still have gone out. Reviewing
// again built a second payment from the change and paid twice.
async function lostReplyIsNotPaidTwice() {
  await restoreWallet();
  await openSend();
  await ui(`fill("To", ${q(DESTINATION)})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  await evaluate(`__fx.loseBroadcastReply = true; true`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("request timed out")`, "the broadcast error");
  await ui(`click("Cancel")`);
  await evaluate(`__fx.loseBroadcastReply = false; true`);
  await reviewPayment();
  await until(`__ui.has("did go out") || __ui.has("Confirm payment")`, "the next step");
  check("a payment whose answer was lost is found, not built again", await evaluate(`__ui.has("did go out")`));
  check("it was broadcast once", (await evaluate(`__fx.broadcasts.length`)) === 1);
}

// Minor: the review cut the destination to 14…10 characters and took a
// payment to the wallet's own address without a word.
async function reviewShowsWholeDestination() {
  await restoreWallet();
  await openSend();
  await ui(`fill("To", ${q(ADDRESS)})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  check("the review shows the whole destination", await evaluate(`document.querySelector(".sub.whole").textContent === ${q(ADDRESS)}`));
  check("and says it is this wallet's own address", await evaluate(`${reviewText}.includes("your own")`));
}

// 1.6: paying a .rxd name. D is someone else's address, O one of this wallet's.
const D = DESTINATION;
const O = ADDRESS;
/** The two lookup hosts' answers for "ryan". */
const ryan = (explorer, core = explorer) => ({ ryan: { "rxdexplorer.com": explorer, "radiantcore.org": core } });
const reviewDisabled = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Review transaction").disabled`;
const nextDisabled = reviewDisabled.replace("Review transaction", "Next");
const formText = `document.querySelector(".content").textContent`;
/** What the payment's review step says; empty on any other screen. */
const reviewText = `(document.querySelector(".topbar h1")?.textContent === "Confirm payment" ? ${formText} : "")`;
const tokenReviewText = reviewText.replace("Confirm payment", "Confirm token transfer");
const RECIPIENT_CHANGED = "The recipient changed. Check it, then review again.";
const checkingButton = `[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Checking the name…" && b.disabled)`;
const fieldValue = (label) =>
  `[...document.querySelectorAll(".field")].find((f) => f.querySelector("label")?.textContent.trim() === ${q(label)}).querySelector("input").value`;

/** Whether the first broadcast transaction has an output with this script (and value, if given). */
async function broadcastPays(script, value) {
  const tx = new radiantjs.Transaction(await evaluate(`__fx.broadcasts[0]`));
  return tx.outputs.some((o) => o.script.toHex() === script && (value === undefined || o.satoshis === value));
}

/** Restore, open Send, and set the name-lookup answers. */
async function openSendWithNames(names, setup = "") {
  await restoreWallet(setup);
  await openSend();
  await evaluate(`__fx.names = ${q(names)}; true`);
}

async function payAnAgreedName() {
  await openSendWithNames(ryan(REG("ryan", D)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Both lookups agree")`, "the lookup");
  check("the form says where ryan.rxd pays, in full", await evaluate(`__ui.has("ryan.rxd pays to") && __ui.has(${q(D)})`));
  check("and until when it is registered", await evaluate(`__ui.has("Registered until") && __ui.has("2028")`));
  await sendNext();
  check("step two repeats the name and the whole address", await evaluate(`${formText}.includes("ryan.rxd") && ${formText}.includes(${q(D)})`));
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  check("the review names ryan.rxd and the whole address", await evaluate(`${reviewText}.includes("ryan.rxd") && ${reviewText}.includes(${q(D)})`));
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Transaction broadcast")`, "the payment to go out");
  check("a name both lookups agree on is paid", (await evaluate(`__fx.broadcasts.length`)) === 1);
  check("the broadcast pays 1 RXD to the address the review showed", await broadcastPays(p2pkhScript(D), 100_000_000));
}

async function conflictBlocksReview() {
  await openSendWithNames(ryan(REG("ryan", D), REG("ryan", O)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("The two lookups disagree about ryan.rxd")`, "the conflict");
  check(
    "both addresses are shown with their hosts",
    await evaluate(`__ui.has(${q("rxdexplorer.com: " + D)}) && __ui.has(${q("radiantcore.org: " + O)})`),
  );
  check("Next is disabled on a conflict", await evaluate(nextDisabled));
}

async function oneSideUnregisteredIsAConflict() {
  await openSendWithNames(ryan(REG("ryan", D), UNREG("ryan")));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("The two lookups disagree about ryan.rxd")`, "the conflict");
  check("the unregistered side says so", await evaluate(`__ui.has("radiantcore.org: not registered")`));
  check("Next is disabled", await evaluate(nextDisabled));
}

async function singleAnswerNeedsATap() {
  await openSendWithNames(ryan(REG("ryan", D), "down"));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Only rxdexplorer.com answered")`, "the single answer");
  check("Next is disabled before the address is accepted", await evaluate(nextDisabled));
  await ui(`click("Use this address")`);
  check("and enabled after", !(await evaluate(nextDisabled)));
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  check("the review shows the whole address", await evaluate(`${reviewText}.includes(${q(D)})`));
}

async function repointedNameStopsReview() {
  await openSendWithNames(ryan(REG("ryan", D)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Both lookups agree")`, "the lookup");
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await evaluate(`__fx.names = ${q(ryan(REG("ryan", O)))}; true`);
  await reviewPayment();
  await until(`__ui.has(${q(RECIPIENT_CHANGED)}) || __ui.has("Confirm payment")`, "the re-check");
  check("a name that changed before Review opens no review", !(await evaluate(`__ui.has("Confirm payment")`)));
  check("the form now shows the new address in full", await evaluate(`${formText}.includes(${q(O)})`));
  check("and says the recipient changed", await evaluate(`__ui.has(${q(RECIPIENT_CHANGED)})`));
  await ui(`fill("To", ${q(D)})`);
  check("the message goes when the To text changes", !(await evaluate(`__ui.has(${q(RECIPIENT_CHANGED)})`)));
}

// Final review C1: an edit during the re-check, even back to the same text,
// clears the accepted answer, so Review must not go on to the review.
async function editDuringRecheckStopsReview() {
  await openSendWithNames(ryan(REG("ryan", D), "down"));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Only rxdexplorer.com answered")`, "the single answer");
  await ui(`click("Use this address")`);
  await evaluate(`__fx.nameDelay = 1500; true`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await sleep(300);
  check("Review says it is checking the name, and takes no second tap", await evaluate(checkingButton));
  await ui(`click("Change")`);
  await ui(`fill("To", "ryan.rx")`);
  await ui(`fill("To", "ryan.rxd")`);
  await sleep(2_000); // the re-check has ended by now
  check("an edit during the re-check opens no review", !(await evaluate(`__ui.has("Confirm payment")`)));
  await until(`__ui.has("Only rxdexplorer.com answered")`, "the new text's lookup");
  check("the form shows the answer again, not accepted", await evaluate(`__ui.has("Use this address") && ${nextDisabled}`));
  check("and still no review", !(await evaluate(`__ui.has("Confirm payment")`)));
}

async function repointedSingleStopsReview() {
  await openSendWithNames(ryan(REG("ryan", D), "down"));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Only rxdexplorer.com answered")`, "the single answer");
  await ui(`click("Use this address")`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await evaluate(`__fx.names = ${q(ryan(REG("ryan", O), "down"))}; true`);
  await reviewPayment();
  await until(`__ui.has("Use this address") || __ui.has("Confirm payment")`, "the re-check");
  check("a single answer that changed opens no review", !(await evaluate(`__ui.has("Confirm payment")`)));
  check("Use this address is back", await evaluate(`__ui.has("Use this address")`));
  check("and Next is disabled", await evaluate(nextDisabled));
}

// Review Focus 1: a lookup still in flight when the To field changes.
async function lateAnswerIsDropped() {
  await openSendWithNames(ryan(REG("ryan", O)));
  await evaluate(`__fx.nameDelay = 1500; true`);
  await ui(`fill("To", "ryan.rxd")`);
  await sleep(600);
  await ui(`fill("To", ${q(D)})`);
  await sleep(2_000);
  check(
    "the late answer is not shown",
    await evaluate(`!${formText}.includes("pays to") && !${formText}.includes(${q(O)})`),
  );
  check("the typed address is", await evaluate(`__ui.has("Address looks valid")`));
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  check(
    "the review pays the typed address, with no name",
    await evaluate(
      `document.querySelector(".sub.whole").textContent === ${q(D)} && !${reviewText}.includes("ryan.rxd")`,
    ),
  );
}

// Review Focus 1, name to name: ryan.rxd's late answer must not attach to bob.rxd.
async function lateAnswerForAnotherName() {
  await openSendWithNames({ ...ryan(REG("ryan", O)), bob: { "rxdexplorer.com": REG("bob", D), "radiantcore.org": REG("bob", D) } });
  await evaluate(`__fx.nameDelay = 1500; true`);
  await ui(`fill("To", "ryan.rxd")`);
  await sleep(600);
  await ui(`fill("To", "bob.rxd")`);
  const noO = `!${formText}.includes(${q(O)})`;
  let clean = await evaluate(noO);
  await sleep(1_400); // ryan's answer would have landed by now, bob's not yet
  clean = (await evaluate(noO)) && clean;
  await until(`__ui.has("bob.rxd pays to")`, "bob's answer");
  clean = (await evaluate(noO)) && clean;
  check("ryan.rxd's address never shows for bob.rxd", clean);
  check("the card shows bob.rxd's whole address", await evaluate(`${formText}.includes(${q(D)})`));
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  check(
    "the review pays bob.rxd's address, named bob.rxd",
    await evaluate(`document.querySelector(".sub.whole").textContent === ${q(D)} && ${reviewText}.includes("bob.rxd")`),
  );
}

async function lookupsOffAsksNobody() {
  await openSendWithNames(ryan(REG("ryan", D)), `__store.setItem("rxd.names.lookups", "0")`);
  await ui(`fill("To", "ryan.rxd")`);
  await sleep(1_000);
  check("the form says lookups are off", await evaluate(`__ui.has("Name lookups are off")`));
  check("no lookup was made", (await evaluate(`__fx.nameRequests.length`)) === 0);
  check("Next is disabled", await evaluate(nextDisabled));
}

async function unknownAndUnreachableNames() {
  await openSendWithNames(ryan(UNREG("ryan")));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("No one has registered ryan.rxd")`, "the not-found answer");
  check("Next is disabled for an unregistered name", await evaluate(nextDisabled));
  await evaluate(`__fx.names = ${q(ryan("down"))}; true`);
  await ui(`fill("To", "ryan.rx")`);
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Couldn't look up ryan.rxd")`, "the unavailable answer");
  check("Next is disabled when no lookup answers", await evaluate(nextDisabled));
}

async function pastedLinkFillsAmount() {
  await openSendWithNames({});
  await ui(`fill("To", ${q(`radiant:${D}?amount=2.5`)})`);
  check("the To field keeps the bare address", (await evaluate(fieldValue("To"))) === D);
  await sendNext();
  check("the link's amount fills Amount", parseFloat(await evaluate(fieldValue("Amount (RXD)"))) === 2.5);
}

async function graceIsSaid() {
  await openSendWithNames(ryan(REG("ryan", D, { status: "grace" })));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("30 day grace period")`, "the grace notice");
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  check("a name in grace can still be paid", !(await evaluate(reviewDisabled)));
}

// 2.0: Send in three steps.
/** The step marker: the step it says, and the name it marks. */
const stepMarked = `(() => { const m = document.querySelector("ol.steps"); return m.getAttribute("aria-label") + ": " + m.querySelector('[aria-current="step"]').textContent; })()`;

async function nextNeedsAPayableRecipient() {
  await openSendWithNames({
    ...ryan(REG("ryan", D)),
    bob: { "rxdexplorer.com": REG("bob", D), "radiantcore.org": "down" },
  });
  check("Next is disabled with no recipient", await evaluate(nextDisabled));
  await ui(`fill("To", ${q(D.slice(0, -1))})`);
  check("and with half an address", await evaluate(nextDisabled));
  await ui(`fill("To", ${q(D)})`);
  check("and enabled with a whole one", !(await evaluate(nextDisabled)));
  await evaluate(`__fx.nameDelay = 800; true`);
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Looking up ryan.rxd")`, "the lookup to start");
  check("it is disabled while a name is looked up", await evaluate(nextDisabled));
  await until(`__ui.has("Both lookups agree")`, "the lookup");
  check("and enabled once both lookups agree", !(await evaluate(nextDisabled)));
  await evaluate(`__fx.nameDelay = 0; true`);
  await ui(`fill("To", "bob.rxd")`);
  await until(`__ui.has("Only rxdexplorer.com answered")`, "the single answer");
  check("a single answer has to be accepted first", await evaluate(nextDisabled));
  await ui(`click("Use this address")`);
  check("then Next is enabled", !(await evaluate(nextDisabled)));
  await ui(`click("Next")`);
  check("step two asks for an amount before Review", await evaluate(reviewDisabled));
}

async function stepsKeepWhatWasTyped() {
  await restoreWallet();
  await openSend();
  check("Send starts at the first step", (await evaluate(stepMarked)) === "Step 1 of 3: Who", await evaluate(stepMarked));
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  check("Next goes to the second", (await evaluate(stepMarked)) === "Step 2 of 3: How much", await evaluate(stepMarked));
  check("which shows the whole address", await evaluate(`document.querySelector(".send-to .address").textContent === ${q(D)}`));
  await ui(`fill("Amount (RXD)", "1")`);
  for (const [what, leave] of [["the arrow", goBack], ["Change", () => ui(`click("Change")`)]]) {
    await leave();
    check(`${what} goes to step one, with the recipient`, (await evaluate(stepMarked)) === "Step 1 of 3: Who" && (await evaluate(fieldValue("To"))) === D);
    await sendNext();
    check("and the amount is still there", (await evaluate(fieldValue("Amount (RXD)"))) === "1");
  }
  const reviewed = async () => {
    await reviewPayment();
    await until(`__ui.has("Confirm payment")`, "the review");
  };
  const typedPassphrase = fieldValue("Confirm passphrase");
  const firstAmount = `document.querySelector(".value.money").textContent`;
  await reviewed();
  check("the review is the third step", (await evaluate(stepMarked)) === "Step 3 of 3: Review", await evaluate(stepMarked));
  for (const [what, leave] of [["Cancel", () => ui(`click("Cancel")`)], ["the arrow", goBack]]) {
    await ui(`fill("Confirm passphrase", "not the passphrase")`);
    await ui(`click("Confirm & send")`);
    await until(`!!document.querySelector(".error")`, "the refusal");
    await leave();
    check(
      `${what} goes from the review to step two, with the amount and without the error`,
      await evaluate(`${stepMarked} === "Step 2 of 3: How much" && ${fieldValue("Amount (RXD)")} === "1" && !document.querySelector(".error")`),
    );
    await reviewed();
    check("the next review asks for the passphrase again", (await evaluate(typedPassphrase)) === "", await evaluate(typedPassphrase));
  }
  await ui(`click("Cancel")`);
  await ui(`fill("Amount (RXD)", "2")`);
  await reviewed();
  check("a review after a change shows a payment built afresh", (await evaluate(firstAmount)) === "2 RXD", await evaluate(firstAmount));
  check("nothing was sent", (await evaluate(`__fx.broadcasts.length`)) === 0);
}

// Going back while Review looks the name up again gives that review up.
async function leavingDuringRecheckOpensNoReview() {
  await openSendWithNames(ryan(REG("ryan", D)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Both lookups agree")`, "the lookup");
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await evaluate(`__fx.nameDelay = 800; true`);
  await reviewPayment();
  await until(checkingButton, "the re-check");
  await goBack();
  check("Back during the re-check goes to step one", (await evaluate(stepMarked)) === "Step 1 of 3: Who");
  await sleep(1_500);
  check("and no review opens over it", (await evaluate(stepMarked)) === "Step 1 of 3: Who" && !(await evaluate(`!!document.querySelector(".error")`)));
  await sendNext();
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  check("Review works again afterwards", await evaluate(`${reviewText}.includes(${q(D)})`));
}

// A review given up must not move the user, or change the recipient, when its look-up ends.
async function abandonedReviewChangesNothing() {
  const checkedSlowly = async () => {
    await openSendWithNames(ryan(REG("ryan", D)));
    await ui(`fill("To", "ryan.rxd")`);
    await until(`__ui.has("Both lookups agree")`, "the lookup");
    await sendNext();
    await ui(`fill("Amount (RXD)", "1")`);
    await evaluate(`__fx.names = ${q(ryan(REG("ryan", O)))}; __fx.nameDelay = 1500; true`);
    await reviewPayment();
    await until(checkingButton, "the re-check");
    await goBack();
  };
  const onStepTwo = (address) =>
    evaluate(`${stepMarked} === "Step 2 of 3: How much" && document.querySelector(".send-to .address").textContent === ${q(address)} && !document.querySelector(".error")`);

  await checkedSlowly();
  await ui(`fill("To", ${q(PAID[0])})`);
  await sendNext();
  check("with another recipient, Review is ready at once", !(await evaluate(reviewDisabled)));
  await sleep(2_000);
  check("the old look-up's end leaves the user on step two, with that recipient", await onStepTwo(PAID[0]), await evaluate(formText));

  await checkedSlowly();
  await sendNext();
  await sleep(2_000);
  check("nor does it swap the address of a name left as it was", await onStepTwo(D), await evaluate(formText));
  await evaluate(`__fx.nameDelay = 0; true`);
  await reviewPayment();
  await until(`__ui.has(${q(RECIPIENT_CHANGED)}) || __ui.has("Confirm payment")`, "the re-check");
  check("the next Review catches that it changed", await evaluate(`__ui.has(${q(RECIPIENT_CHANGED)}) && !__ui.has("Confirm payment") && ${formText}.includes(${q(O)})`));
}

async function failedBroadcastResendsTheSamePayment() {
  await restoreWallet();
  await openSend();
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  await evaluate(`__fx.loseBroadcastReply = true; true`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("It may still have gone out")`, "the broadcast error");
  check("a failed broadcast stays on the review", (await screenName()) === "Confirm payment", await screenName());
  await evaluate(`__fx.loseBroadcastReply = false; true`);
  check("and is remembered", (await unsettledKept()) !== "");
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Transaction broadcast")`, "the payment to go out");
  check("until it is known to be out", (await unsettledKept()) === "", await unsettledKept());
  check("confirming again sends the same signed payment", await evaluate(`__fx.broadcasts.length === 2 && __fx.broadcasts[0] === __fx.broadcasts[1]`));
}

/** On step two of Send, after a payment whose answer was lost. */
async function loseAPayment() {
  await restoreWallet();
  await openSend();
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  await evaluate(`__fx.loseBroadcastReply = true; true`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("It may still have gone out")`, "the broadcast error");
  await ui(`click("Cancel")`);
  await evaluate(`__fx.loseBroadcastReply = false; true`);
}

// While nobody can say whether the last payment went out, no other may be built.
async function unknownLastPaymentStopsReview() {
  await loseAPayment();
  await evaluate(`__fx.dropReload = "bodies"; true`); // the server no longer answers for a transaction
  await reviewPayment();
  await until(`!!document.querySelector(".error") || __ui.has("Confirm payment")`, "the check of the last payment");
  const said = await evaluate(`document.querySelector(".error")?.textContent`);
  check(
    "a last payment that cannot be checked is said",
    said === "Could not check whether your last payment went out: server dropped the request. Try again before sending another.",
    said,
  );
  check("and no review opens", (await evaluate(stepMarked)) === "Step 2 of 3: How much" && !(await evaluate(`__ui.has("Confirm payment")`)));
  check("nor is anything else sent", (await evaluate(`__fx.broadcasts.length`)) === 1);
}

/**
 * On Home, after the wallet has sent its first `count` payments and proven them.
 * The first chain check of a restored wallet fails, so the refresh makes another.
 */
async function sendAndProve(count, more = "") {
  await restoreWallet();
  await until(`${lineSays} === "Not verified"`, "the first chain check");
  await evaluate(`__fx.tip = ${CHECKPOINT_HEIGHT}; __fx.addSent(${count}); ${more}; true`);
  await refreshScan();
  await tab("activity");
  await until(`[...document.querySelectorAll("#activity-rows .pill")].filter((p) => p.textContent.trim() === "proven").length === ${count}`, "the proofs");
}

const recentOffered = `[...document.querySelectorAll("#recent-recipients button")].map((b) => b.getAttribute("aria-label")).join()`;
const pays = (...addresses) => addresses.map((address) => `Pay ${address} again`).join();

async function recentRecipientsAreOffered() {
  const recent = () => evaluate(recentOffered);
  const titles = `[...document.querySelectorAll("#activity-rows .title")].map((t) => t.textContent).join()`;
  const short = (address) => `${address.slice(0, 8)}…${address.slice(-6)}`;
  const NOTE = "From your recent payments. Nothing extra is stored.";
  /** Send, opened after those payments; returns the titles of Activity's rows. */
  const afterSending = async (count, more) => {
    await sendAndProve(count, more);
    const rows = await evaluate(titles);
    await backHome();
    await openSend();
    return rows;
  };
  await restoreWallet();
  await until(`${activityRows} === 1`, "the history");
  await openSend();
  check("with nothing sent there is no Recent", !(await evaluate(`__ui.has("Recent") || __ui.has(${q(NOTE)})`)));

  let rows = await afterSending(1);
  check("a token transfer is titled Sent", rows === "Sent,Received", rows);
  check("and adds no recent address", !(await evaluate(`__ui.has("Recent")`)));

  rows = await afterSending(4);
  const [p0, p1, p2, p3, p4, p5] = PAID;
  check("a sent row is titled with the address paid", rows === `${short(p0)},${short(p1)},${short(p0)},Sent,Received`, rows);
  check("Recent lists each address paid once, newest first", (await recent()) === pays(p0, p1), await recent());
  check("shortened, with where they come from", await evaluate(`__ui.has(${q(short(p1))}) && __ui.has(${q(NOTE)})`));
  await ui(`click(${q(`Pay ${p1} again`)})`);
  check("tapping one fills To", (await evaluate(fieldValue("To"))) === p1);
  check("checked like a typed address", await evaluate(`__ui.has("Address looks valid") && !${nextDisabled}`));
  await sendNext();
  check("and step two shows it whole", await evaluate(`${formText}.includes(${q(p1)})`));

  rows = await afterSending(8, "__fx.addInvented()");
  check("an unproven sent payment is in Activity", rows.startsWith(`${short(INVENTED_TO)},${short(p5)},`), rows);
  check("but is not offered in Recent", !(await recent()).includes(INVENTED_TO));
  check("and no more than the newest five", (await recent()) === pays(p5, p4, p3, p2, p0), await recent());
  const kept = await evaluate(`__store.values().join()`);
  check("none of them is stored", !PAID.some((address) => kept.includes(address)));
}

/** The step on screen fits the popup, 400 px wide. Leaves the page scrolled to its end, for the next step. */
async function stepFits(step) {
  const small = await evaluate(
    `[...document.querySelectorAll("button, input")].filter((b) => b.offsetWidth < 44 || b.offsetHeight < 44).map((b) => (b.getAttribute("aria-label") ?? b.textContent) + " " + b.offsetWidth + "x" + b.offsetHeight).join()`,
  );
  check(`${step}: every control is at least 44 px both ways`, small === "", small);
  check(`${step}: nothing runs off the side`, await evaluate(`document.documentElement.scrollWidth <= innerWidth`));
  check(`${step}: it starts at its top`, (await evaluate(`scrollY`)) === 0, String(await evaluate(`scrollY`)));
  await evaluate(`scrollTo(0, document.documentElement.scrollHeight); true`);
}

async function stepsFitASmallPhone() {
  await sendAndProve(8);
  await tab("home");
  await popupSize();
  try {
    await openSend();
    await ui(`fill("To", ${q(D)})`);
    check("who: with five recent recipients", (await evaluate(`document.querySelectorAll("#recent-recipients button").length`)) === 5);
    await stepFits("who");
    await sendNext();
    await ui(`fill("Amount (RXD)", "1")`);
    await stepFits("how much");
    await reviewPayment();
    await until(`__ui.has("Confirm payment")`, "the review");
    await stepFits("review");
  } finally {
    await popupSize();
  }
}

// Minor: the token send screen was double-encoded UTF-8 ("Â·", "â€”").
async function tokenSendTextIsClean() {
  await restoreWallet();
  await openTokenSendForm();
  let garbled = "";
  const readScreen = async () => {
    garbled += await evaluate(`(document.body.textContent.match(/[\u00c2\u00c3\u00e2][\u0080-\u20ff]/g) ?? []).join(" ")`);
  };
  await readScreen();
  await ui(`fill("To", ${q(DESTINATION)})`);
  await sendNext();
  await readScreen();
  await reviewTransfer();
  await until(`__ui.has("Confirm token transfer")`, "the token review");
  await readScreen();
  check("no double-encoded characters on the token send screen", garbled === "", garbled);
  check(
    "the NFT review says the RXD inside goes with it",
    await evaluate(`${tokenReviewText}.includes("0.0001 RXD")`),
  );
}

// Minor: after sending a whole token, the next scan no longer found it and
// closed the screen that showed the transaction id.
async function wholeTokenSendKeepsTxid() {
  await restoreWallet();
  await openTokenSendForm();
  await ui(`fill("To", ${q(DESTINATION)})`);
  await sendNext();
  await reviewTransfer();
  await until(`__ui.has("Confirm token transfer")`, "the token review");
  await evaluate(`__fx.spendTokenOnBroadcast = true; true`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Token transaction broadcast")`, "the transfer to go out");
  await sleep(1500);
  check(
    "the transaction id stays on screen after the token leaves the wallet",
    await evaluate(`__ui.has("Token transaction broadcast")`),
  );
}

/** Restore, open the NFT's token Send screen, and set the name-lookup answers. */
async function openTokenSendWithNames(names) {
  await restoreWallet();
  await openTokenSendForm();
  await evaluate(`__fx.names = ${q(names)}; true`);
}
const tokenReviewDisabled = reviewDisabled.replace("Review transaction", "Review transfer");

async function tokenToAnAgreedName() {
  await openTokenSendWithNames(ryan(REG("ryan", D)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Both lookups agree")`, "the lookup");
  await sendNext();
  await reviewTransfer();
  await until(`__ui.has("Confirm token transfer")`, "the token review");
  check(
    "the review shows ryan.rxd above the whole address",
    await evaluate(`(() => { const t = ${tokenReviewText}; const n = t.indexOf("ryan.rxd"); return n >= 0 && n < t.indexOf(${q(D)}); })()`),
  );
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Token transaction broadcast")`, "the transfer to go out");
  check("one transfer is broadcast", (await evaluate(`__fx.broadcasts.length`)) === 1);
  check("its token output pays the address the review showed", await broadcastPays(nftScript(D, packRef(NFT_REF_TXID, 0))));
}

async function tokenConflictBlocksReview() {
  await openTokenSendWithNames(ryan(REG("ryan", D), REG("ryan", O)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("The two lookups disagree about ryan.rxd")`, "the conflict");
  check("Next is disabled on a conflict", await evaluate(nextDisabled));
}

async function tokenRepointedStopsReview() {
  await openTokenSendWithNames(ryan(REG("ryan", D)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Both lookups agree")`, "the lookup");
  await sendNext();
  await evaluate(`__fx.names = ${q(ryan(REG("ryan", O)))}; __fx.nameDelay = 1500; true`);
  await reviewTransfer();
  await sleep(300);
  check("Review transfer says it is checking the name, and takes no second tap", await evaluate(checkingButton));
  await until(`__ui.has(${q(RECIPIENT_CHANGED)}) || __ui.has("Confirm token transfer")`, "the re-check");
  check("a name that changed before Review opens no review", !(await evaluate(`__ui.has("Confirm token transfer")`)));
  check("the form now shows the new address in full", await evaluate(`${formText}.includes(${q(O)})`));
  check("and says the recipient changed", await evaluate(`__ui.has(${q(RECIPIENT_CHANGED)})`));
  await ui(`fill("To", ${q(D)})`);
  check("the message goes when the To text changes", !(await evaluate(`__ui.has(${q(RECIPIENT_CHANGED)})`)));
}

async function tokenLinkAmountIsDropped() {
  await openTokenSendWithNames({});
  await ui(`fill("To", ${q(`radiant:${D}?amount=2.5`)})`);
  check("the To field keeps the bare address", (await evaluate(fieldValue("To"))) === D);
  check("the form says the RXD amount was not used", await evaluate(`__ui.has("The amount in that link is in RXD and was not used.")`));
  await ui(`fill("To", ${q(O)})`);
  check("the note goes when the To text changes", !(await evaluate(`__ui.has("was not used")`)));
}

// Minor: a token transfer whose answer was lost was sent again after a refresh.
async function lostTokenReplyIsNotSentTwice() {
  await restoreWallet();
  await openTokenSendForm();
  await ui(`fill("To", ${q(DESTINATION)})`);
  await sendNext();
  await reviewTransfer();
  await until(`__ui.has("Confirm token transfer")`, "the token review");
  await evaluate(`__fx.loseBroadcastReply = true; true`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("request timed out")`, "the broadcast error");
  check(
    "the error leaves the review for step two, which can check what became of it",
    await evaluate(`${stepMarked} === "Step 2 of 3: How much" && __ui.has("It may still have gone out: Review transfer checks before anything is sent again.")`),
  );
  await evaluate(`__fx.loseBroadcastReply = false; true`);
  await reviewTransfer();
  await until(`__ui.has("did go out") || __ui.has("Confirm token transfer")`, "the next step");
  check("a transfer whose answer was lost is found, not sent again", await evaluate(`__ui.has("did go out")`));
  check("it was broadcast once", (await evaluate(`__fx.broadcasts.length`)) === 1);
}

// 2.0: a token is sent in the same three steps.
/** Restore a wallet that holds a fungible token as well, and open its Send screen. */
async function openFtSend(names = {}) {
  await restoreWallet();
  await evaluate(`__fx.addFt(); __fx.names = ${q(names)}; true`);
  await refreshScan();
  await openTokenSendForm(1);
}
const AMOUNT = "Amount (base units)";
const errorText = `(document.querySelector(".error")?.textContent ?? "")`;

/** The token's review, from step two. */
async function reviewedTransfer() {
  await reviewTransfer();
  await until(`__ui.has("Confirm token transfer")`, "the token review");
}

async function tokenStepsInOrder() {
  await openFtSend();
  check("token Send starts at the first step", (await evaluate(stepMarked)) === "Step 1 of 3: Who", await evaluate(stepMarked));
  check("which says which token is sent, and asks no amount", await evaluate(`__ui.has("You hold 1,000") && !__ui.has(${q(AMOUNT)}) && !__ui.has("Review transfer")`));
  check("Next needs a recipient", await evaluate(nextDisabled));
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  check("Next goes to the second", (await evaluate(stepMarked)) === "Step 2 of 3: How much", await evaluate(stepMarked));
  check("which shows the token and the whole address", await evaluate(`__ui.has("You hold 1,000") && document.querySelector(".send-to .address").textContent === ${q(D)}`));
  check("and asks for an amount before Review", await evaluate(tokenReviewDisabled));
  for (const [amount, said] of [["1.5", "Enter a whole number of base units"], ["1001", "You hold 1,000 of this token"]]) {
    await ui(`fill(${q(AMOUNT)}, ${q(amount)})`);
    await reviewTransfer();
    await sleep(200);
    check(`${amount} units open no review`, await evaluate(`${errorText} === ${q(said)} && ${stepMarked} === "Step 2 of 3: How much"`), await evaluate(errorText));
  }
  await ui(`click("Max")`);
  check("Max is the whole balance", (await evaluate(fieldValue(AMOUNT))) === "1000", await evaluate(fieldValue(AMOUNT)));
  await reviewedTransfer();
  check("the review is the third step", (await evaluate(stepMarked)) === "Step 3 of 3: Review", await evaluate(stepMarked));
  check("the whole balance is said to be sent", await evaluate(`${tokenReviewText}.includes("1,000 units") && __ui.has("whole-balance send")`));
  await ui(`click("Cancel")`);
  await ui(`fill(${q(AMOUNT)}, "250")`);
  await reviewedTransfer();
  check("the next review has the new amount", await evaluate(`${tokenReviewText}.includes("250 units") && __ui.has("partial send")`));
  check("nothing is signed or sent before it is confirmed", (await evaluate(`__fx.broadcasts.length`)) === 0);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Token transaction broadcast")`, "the transfer to go out");
  check("the transfer pays 250 units to the address shown", await broadcastPays(ftScript(D, FT_REF), 250));
  check("and the other 750 come back", await broadcastPays(ftScript(ADDRESS, FT_REF), 750));
}

async function wholeTokenAsksNoAmount() {
  await openTokenSendWithNames({});
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  check("a whole token has no amount to type", await evaluate(`!document.querySelector("input") && !__ui.has("Max")`));
  check("step two says what is sent", await evaluate(`__ui.has("Whole token · 0.0001 RXD inside")`));
  check("and Review is ready", !(await evaluate(tokenReviewDisabled)));
}

// The token review used to keep a typed passphrase and its error when it was closed.
async function leavingTokenReviewForgets() {
  await openFtSend();
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await ui(`fill(${q(AMOUNT)}, "400")`);
  for (const [what, leave] of [["the arrow", goBack], ["Change", () => ui(`click("Change")`)]]) {
    await leave();
    check(`${what} goes to step one, with the recipient`, (await evaluate(stepMarked)) === "Step 1 of 3: Who" && (await evaluate(fieldValue("To"))) === D);
    await sendNext();
    check("and the amount is still there", (await evaluate(fieldValue(AMOUNT))) === "400");
  }
  const typedPassphrase = fieldValue("Confirm passphrase");
  await reviewedTransfer();
  for (const [what, leave] of [["Cancel", () => ui(`click("Cancel")`)], ["the arrow", goBack]]) {
    await ui(`fill("Confirm passphrase", "not the passphrase")`);
    await ui(`click("Confirm & send")`);
    await until(`!!document.querySelector(".error")`, "the refusal");
    await leave();
    await sleep(100);
    check(`${what} leaves the token review for the form, with the amount`, await evaluate(`!__ui.has("Confirm token transfer") && ${fieldValue(AMOUNT)} === "400"`));
    check(`${what} clears the review's error`, (await evaluate(errorText)) === "", await evaluate(errorText));
    await reviewedTransfer();
    check("the next token review asks for the passphrase again", (await evaluate(typedPassphrase)) === "", await evaluate(typedPassphrase));
  }
  check("nothing was sent", (await evaluate(`__fx.broadcasts.length`)) === 0);
}

// A token review given up must not move the user, or change the recipient, when its look-up ends.
async function abandonedTokenReviewChangesNothing() {
  await openTokenSendWithNames(ryan(REG("ryan", D)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Both lookups agree")`, "the lookup");
  await sendNext();
  await evaluate(`__fx.names = ${q(ryan(REG("ryan", O)))}; __fx.nameDelay = 1500; true`);
  await reviewTransfer();
  await until(checkingButton, "the re-check");
  await goBack();
  check("Back during the re-check goes to step one", (await evaluate(stepMarked)) === "Step 1 of 3: Who", await evaluate(stepMarked));
  await sendNext();
  check("Review is ready again at once", !(await evaluate(tokenReviewDisabled)));
  await sleep(2_000);
  check(
    "the old look-up's end opens nothing, says nothing and swaps no address",
    await evaluate(`${stepMarked} === "Step 2 of 3: How much" && document.querySelector(".send-to .address").textContent === ${q(D)} && !${errorText}`),
    await evaluate(formText),
  );
  await evaluate(`__fx.nameDelay = 0; true`);
  await reviewTransfer();
  await until(`__ui.has(${q(RECIPIENT_CHANGED)}) || __ui.has("Confirm token transfer")`, "the re-check");
  check("the next Review catches that it changed", await evaluate(`__ui.has(${q(RECIPIENT_CHANGED)}) && !__ui.has("Confirm token transfer") && ${formText}.includes(${q(O)})`));
}

/** On step two of the NFT's Send, after a transfer whose answer was lost. */
async function loseATransfer() {
  await openTokenSendWithNames({});
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await reviewedTransfer();
  await evaluate(`__fx.loseBroadcastReply = true; true`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("It may still have gone out")`, "the broadcast error");
  await evaluate(`__fx.loseBroadcastReply = false; true`);
}

async function lastTransferIsSettledFirst() {
  await loseATransfer();
  await evaluate(`__fx.dropReload = "bodies"; true`); // the server no longer answers for a transaction
  await reviewTransfer();
  await until(`${errorText}.includes("Could not check") || __ui.has("Confirm token transfer")`, "the check of the last transfer");
  const said = await evaluate(errorText);
  check(
    "a last transfer that cannot be checked is said",
    said === "Could not check whether your last transfer went out: server dropped the request. Try again before sending another.",
    said,
  );
  check("and no token review opens", (await evaluate(stepMarked)) === "Step 2 of 3: How much" && !(await evaluate(`__ui.has("Confirm token transfer")`)));
  // Nobody sees this answer, so the transfer is not forgotten.
  await evaluate(`__fx.dropReload = ""; __fx.delay = 600; true`);
  const answered = await lastPaymentAnswer();
  await reviewTransfer();
  await goBack();
  check("Back gives the check up", (await evaluate(stepMarked)) === "Step 1 of 3: Who", await evaluate(stepMarked));
  await answered();
  await sendNext();
  await reviewTransfer();
  await until(`__ui.has("did go out") || __ui.has("Confirm token transfer")`, "the answer", 5_000).catch(() => {});
  check("and the next one says that the transfer did go out", await evaluate(`__ui.has("Your earlier transfer did go out. Nothing new was sent.")`));
  check("and nothing more was sent", (await evaluate(`__fx.broadcasts.length`)) === 1);
}

/** Where the browser keeps the txid of a payment that may have gone out. */
const unsettledKey = (address, network = "mainnet") => `rxd.wallet.unsettled.${network}.${address}`;
/** All it keeps of such payments, as "key=value". */
const unsettledKept = () => evaluate(`__record.kept()`);
/** The txid of the first broadcast transaction. */
const lostTxid = async () => new radiantjs.Transaction(await evaluate(`__fx.broadcasts[0]`)).id;

/** What the last payment's checks share between Send and token Send. `fill` goes from Home to step two. */
const BOTH_SENDS = [
  {
    what: "a payment",
    lose: loseAPayment,
    fill: async () => {
      await openSend();
      await ui(`fill("To", ${q(D)})`);
      await sendNext();
      await ui(`fill("Amount (RXD)", "1")`);
    },
    review: reviewPayment,
    button: "Review transaction",
    checking: "Checking your last payment…",
    heading: "Confirm payment",
    unknown: "Could not check whether your last payment went out: server dropped the request. Try again before sending another.",
    wentOut: "Your earlier payment did go out. Nothing new was sent.",
  },
  {
    what: "a token transfer",
    lose: loseATransfer,
    fill: async () => {
      await openTokenSendForm();
      await ui(`fill("To", ${q(D)})`);
      await sendNext();
    },
    review: reviewTransfer,
    button: "Review transfer",
    checking: "Checking your last transfer…",
    heading: "Confirm token transfer",
    unknown: "Could not check whether your last transfer went out: server dropped the request. Try again before sending another.",
    wentOut: "Your earlier transfer did go out. Nothing new was sent.",
  },
];
const STEP_ONE = "Step 1 of 3: Who";
const STEP_TWO = "Step 2 of 3: How much";
const onQuietStep = (step) => evaluate(`document.querySelector("ol.steps") !== null && ${stepMarked} === ${q(step)} && !${errorText}`);

/** An expression for how many answers about the payment now remembered have come. */
const lastPaymentAnswers = async () => `__fx.txAnswered.filter((t) => t === ${q((await unsettledKept()).split("=")[1])}).length`;

/** Before Review asks about the last payment: a function that waits for the answer to that question. */
async function lastPaymentAnswer() {
  const count = await lastPaymentAnswers();
  const before = await evaluate(count);
  return async () => {
    await until(`${count} > ${before}`, "the late answer", 5_000);
    await sleep(200); // for the app to act on it
  };
}

/** Tap Review with a slow server, and check what the step shows until it answers. Returns the wait for the answer. */
async function askSlowly({ what, review, button, checking }, when) {
  await evaluate(`__fx.delay = 1200; true`);
  const answered = await lastPaymentAnswer();
  await review();
  await sleep(50);
  check(
    `${what}, ${when}: while the server is asked the step says so, and Review is off`,
    await evaluate(`${stepMarked} === ${q(STEP_TWO)} && ${formText}.includes(${q(checking)}) && ${reviewDisabled.replace("Review transaction", button)}`),
    await evaluate(formText),
  );
  return answered;
}

// An answer that lands on a step its user has left is not seen, so the wallet must not
// forget the payment for it: the next Review would pay twice.
async function leavingWhileTheLastPaymentIsChecked() {
  const WAYS = [["the arrow", goBack], ["Change", () => ui(`click("Change")`)]];
  for (const send of BOTH_SENDS) {
    const { lose, fill, review, heading, checking, unknown, wentOut } = send;
    /** Review is still waiting for something. */
    const reviewOff = `[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === ${q(send.button)} && b.disabled)`;
    const leaveBy = async ([way, leave], when) => {
      const answered = await askSlowly(send, when);
      await leave();
      check(`and ${way} leaves the step at once`, await onQuietStep(STEP_ONE), await evaluate(formText));
      await answered();
    };
    await lose();
    const kept = `${unsettledKey(ADDRESS)}=${await lostTxid()}`;
    await evaluate(`__fx.dropReload = "bodies"; true`); // the server no longer answers for a transaction
    await askSlowly(send, "the look-up fails");
    await until(`!!${errorText}`, "the error", 5_000);
    check("then the error shows, on step two", (await evaluate(errorText)) === unknown && (await evaluate(stepMarked)) === STEP_TWO, await evaluate(errorText));
    check("the line about the check is gone", !(await evaluate(`__ui.has(${q(checking)})`)));
    check("and the payment is still remembered", (await unsettledKept()) === kept, await unsettledKept());

    await evaluate(`__fx.dropReload = ""; true`);
    for (const way of WAYS) {
      await leaveBy(way, "it did go out");
      check("the late answer changes nothing on screen", await onQuietStep(STEP_ONE), await evaluate(formText));
      check("and the payment is still remembered", (await unsettledKept()) === kept, await unsettledKept());
      await sendNext();
    }
    // Out of Send altogether.
    const answered = await askSlowly(send, "it did go out");
    await goBack();
    await goBack();
    check("a second Back leaves Send", await evaluate(`!document.querySelector("ol.steps")`));
    await answered();
    check("where nothing is said either, and the payment is still remembered", !(await evaluate(`__ui.has("did go out")`)) && (await unsettledKept()) === kept, await unsettledKept());
    await evaluate(`__fx.delay = 5; true`);
    if (!(await evaluate(`__ui.has("Total balance")`))) await backToHome();
    await fill();
    await review();
    await until(`__ui.has("did go out") || __ui.has(${q(heading)})`, "the answer", 5_000);
    check("Send, opened again, asks again and says that it did go out", await evaluate(`__ui.has(${q(wentOut)})`));
    check("nothing more was sent", (await evaluate(`__fx.broadcasts.length`)) === 1);

    await lose();
    await evaluate(`__fx.broadcasts = []; true`); // the server never received it
    await leaveBy(WAYS[0], "it never went out");
    check("the late answer opens no review", await onQuietStep(STEP_ONE), await evaluate(formText));
    check("and a payment the server never saw is forgotten", (await unsettledKept()) === "", await unsettledKept());
    await sendNext();
    await review();
    await until(`!${reviewOff} || __ui.has(${q(heading)})`, "Review to end", 5_000);
    check("so the next one can be reviewed", await evaluate(`__ui.has(${q(heading)})`), await evaluate(formText));

    await lose();
    await evaluate(`__fx.broadcasts = []; true`);
    await askSlowly(send, "it never went out, and the user stays");
    await until(`!${reviewOff} || __ui.has(${q(heading)})`, "Review to end", 5_000);
    check("then that same tap opens the review", await evaluate(`__ui.has(${q(heading)})`), await evaluate(formText));
    check("and the payment is forgotten", (await unsettledKept()) === "", await unsettledKept());
  }
}

/** Home from any screen: by the bar where there is one, by the Back arrow where there is none. */
async function backToHome() {
  for (let i = 0; i < 5 && !(await evaluate(`__ui.has("Total balance")`)); i++) {
    if (await evaluate(`!!document.querySelector(".tabbar")`)) await tab("home");
    else await goBack();
  }
}

// A question given up must not touch the visit, or the question, that came after it.
async function abandonedQuestionChangesNothing() {
  for (const send of BOTH_SENDS) {
    const { lose, checking, unknown, wentOut } = send;
    await lose();
    await evaluate(`__fx.dropReload = "bodies"; true`);
    const givenUp = await askSlowly(send, "given up");
    await goBack();
    await sendNext();
    check("back on step two, Review is ready and no check is said to run", await evaluate(`!${reviewDisabled.replace("Review transaction", send.button)} && !__ui.has(${q(checking)})`));
    await givenUp();
    check("the old question's failure is not shown there", await onQuietStep(STEP_TWO), await evaluate(errorText));

    // Two questions, 500 ms apart or more: the first one's failure comes while the second is open.
    const answers = await lastPaymentAnswers();
    const before = await evaluate(answers);
    const first = await askSlowly(send, "asked twice, the first");
    await goBack();
    await sendNext();
    await sleep(500);
    await askSlowly(send, "asked twice, the second");
    check("the first has no answer yet", (await evaluate(answers)) === before);
    await first();
    check(
      "the first one's end neither ends the second nor shows an error",
      await evaluate(`__ui.has(${q(checking)}) && ${reviewDisabled.replace("Review transaction", send.button)} && !${errorText}`),
      await evaluate(formText),
    );
    await until(`!!${errorText}`, "the second one's error", 5_000);
    check("the second one's failure is", (await evaluate(errorText)) === unknown, await evaluate(errorText));

    // With a name to pay: its look-up comes after the question, and must not start.
    await goBack();
    await evaluate(`__fx.delay = 5; __fx.dropReload = ""; __fx.names = ${q(ryan(REG("ryan", D)))}; true`);
    await ui(`fill("To", "ryan.rxd")`);
    await until(`__ui.has("Both lookups agree")`, "the lookup");
    await sendNext();
    const sent = await evaluate(`__fx.broadcasts`);
    await evaluate(`__fx.broadcasts = []; __fx.nameDelay = 3000; true`); // never went out
    const lookups = await evaluate(`__fx.nameRequests.length`);
    const answered = await askSlowly(send, "to a name");
    await goBack();
    await sendNext();
    await answered();
    check("a question given up looks no name up", (await evaluate(`__fx.nameRequests.length`)) === lookups && !(await evaluate(checkingButton)));
    check("and leaves step two as it is", await onQuietStep(STEP_TWO), await evaluate(formText));
    check("nothing was sent meanwhile", sent.length === 1 && (await evaluate(`__fx.broadcasts.length`)) === 0 && !(await evaluate(`__ui.has(${q(wentOut)})`)));
  }
}

// The wallet's memory of a payment that may be out used to end with a lock: the next
// Send built another without asking.
async function unknownPaymentOutlivesTheSession() {
  // Each way ends on Home: a lock asks for the passphrase again, a popup opened
  // again inside the stay-unlocked time does not.
  const WAYS = [
    [
      "a lock",
      async () => {
        await backToHome();
        await lockFromSettings();
        await unlock();
      },
    ],
    [
      "a restart of the app",
      async () => {
        await evaluate(`sessionStorage.setItem("flow.broadcasts", JSON.stringify(__fx.broadcasts)); true`);
        await restartApp(reopened);
      },
    ],
  ];
  for (const send of BOTH_SENDS) {
    const { what, lose, fill, review, heading, wentOut, unknown } = send;
    for (const [after, end] of WAYS) {
      await lose();
      const txid = await lostTxid();
      await end();
      await fill();
      await evaluate(`__fx.dropReload = "bodies"; __fx.txAsked = []; true`);
      await review();
      await until(`!!${errorText} || __ui.has(${q(heading)})`, "the check of the last one");
      check(`${what}, after ${after}: with no answer about it no other is built`, (await evaluate(errorText)) === unknown, await evaluate(errorText));
      await evaluate(`__fx.dropReload = ""; true`);
      await askSlowly(send, `after ${after}`);
      check("and it is this payment that is asked about", (await evaluate(`__fx.txAsked.filter((t) => t === ${q(txid)}).length`)) === 2);
      await until(`__ui.has("did go out") || __ui.has(${q(heading)})`, "the answer", 5_000);
      check("it is said that it did go out", await evaluate(`__ui.has(${q(wentOut)}) && __ui.has(${q(txid)})`));
      check("and no second one is sent", (await evaluate(`__fx.broadcasts.length`)) === 1);
      check("once said, it is forgotten", (await unsettledKept()) === "", await unsettledKept());
      await evaluate(`__fx.delay = 5; true`);
      await until(`!document.querySelector("#busy-title")`, "the refresh to end", 60_000);
      await ui(`click("Done")`);
      await fill();
      await evaluate(`__fx.txAsked = []; true`);
      await review();
      await until(`__ui.has("did go out") || __ui.has(${q(heading)})`, "the next step");
      check("a later one is reviewed without asking again", await evaluate(`__ui.has(${q(heading)}) && !__fx.txAsked.includes(${q(txid)})`));
    }
  }
}

/** From step two: confirm, to a server that takes the broadcast and never answers. */
async function confirmUnanswered({ review, heading }) {
  await review();
  await until(`__ui.has(${q(heading)})`, "the review");
  await evaluate(`__fx.holdBroadcastReply = true; true`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__fx.broadcasts.length === 1`, "the server to receive it");
}

// The popup is closed while a broadcast waits for its answer: no error is ever shown, and
// the payment is out. (Nothing can lock the wallet then: the review cannot be left while
// it sends, and the extension has no auto-lock.)
async function endedWhileTheBroadcastWaits() {
  const WAYS = [
    [
      "ended",
      async () => {
        await evaluate(`sessionStorage.setItem("flow.broadcasts", JSON.stringify(__fx.broadcasts)); true`);
        await restartApp(reopened);
      },
    ],
  ];
  for (const send of BOTH_SENDS) {
    for (const [how, end] of WAYS) {
      await restoreWallet();
      await send.fill();
      await confirmUnanswered(send);
      check(`${send.what}, ${how} while it is sent: no error was shown before`, await evaluate(`__ui.has("Sending…") && !${errorText}`));
      const kept = `${unsettledKey(ADDRESS)}=${await lostTxid()}`;
      await end();
      check("it is remembered", (await unsettledKept()) === kept, await unsettledKept());
      await send.fill();
      await askSlowly(send, `${how} while it was sent`);
      await until(`__ui.has("did go out") || __ui.has(${q(send.heading)})`, "the answer", 5_000);
      check("the next Review says that it did go out", await evaluate(`__ui.has(${q(send.wentOut)})`));
      check("and it was broadcast once", (await evaluate(`__fx.broadcasts.length`)) === 1);
    }
  }
}

async function paymentIsRememberedWhileItIsSent() {
  for (const { what, fill, review, heading } of BOTH_SENDS) {
    await restoreWallet();
    await fill();
    await review();
    await until(`__ui.has(${q(heading)})`, "the review");
    await ui(`fill("Confirm passphrase", "not the passphrase")`);
    await ui(`click("Confirm & send")`);
    await until(`!!${errorText}`, "the refusal");
    check(`${what}: a refused passphrase leaves nothing to remember`, (await unsettledKept()) === "", await unsettledKept());
    await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
    await ui(`click("Confirm & send")`);
    await until(`document.querySelector(".topbar h1")?.textContent === "Sent"`, "it to go out");
    const kept = await evaluate(`__fx.keptAtBroadcast.join()`);
    check("it was remembered before the server received it", kept === `${unsettledKey(ADDRESS)}=${await lostTxid()}`, kept);
    check("and is forgotten once it is out", (await unsettledKept()) === "", await unsettledKept());
  }
}

// A payment that could not be built was never sent, so there is nothing to ask about.
async function unbuiltPaymentIsNotRemembered() {
  await restoreWallet();
  await openSend();
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "5000")`);
  await reviewPayment();
  await until(`!!${errorText}`, "the refusal");
  check("a payment that cannot be built leaves nothing to remember", (await unsettledKept()) === "" && (await evaluate(`__fx.broadcasts.length`)) === 0, await evaluate(errorText));

  await restoreWallet();
  await evaluate(`__fx.dropRxd(); true`);
  await refreshScan();
  await openTokenSendForm();
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await reviewedTransfer();
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`!!${errorText}`, "the refusal");
  check("nor does a transfer whose fee cannot be paid", (await evaluate(errorText)).startsWith("No RXD in this wallet") && (await unsettledKept()) === "" && (await evaluate(`__fx.broadcasts.length`)) === 0, await evaluate(errorText));
}

// A notice that comes while the popup is hidden has been seen by nobody.
async function hiddenNoticeIsNotForgotten() {
  await loseAPayment();
  const kept = `${unsettledKey(ADDRESS)}=${await lostTxid()}`;
  await backToHome();
  const send = BOTH_SENDS[0];
  await send.fill();
  await askSlowly(send, "the app is then hidden");
  await evaluate(`__fx.setVisible(false); true`);
  await until(`__ui.has("did go out")`, "the answer", 5_000);
  await sleep(200);
  check("an answer that came while the app was hidden is not taken as seen", (await unsettledKept()) === kept, await unsettledKept());
  await evaluate(`__fx.delay = 5; __fx.setVisible(true); true`);
}

async function unknownPaymentIsOneWallets() {
  const other = "ab".repeat(32);
  const planted = [
    [unsettledKey(OTHER_FIRST), other], // another wallet
    [unsettledKey(ADDRESS, "testnet"), other], // this one on the other network
    [unsettledKey(ADDRESS), "not a txid"],
  ];
  await restoreWallet(`__record.file = ${q(Object.fromEntries(planted))}`);
  await BOTH_SENDS[0].fill();
  await evaluate(`__fx.txAsked = []; true`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment") || !!${errorText}`, "the next step");
  const asked = await evaluate(`__fx.txAsked.filter((t) => t === ${q(other)} || t === "not a txid").join()`);
  check("another wallet's payment, the other network's and a value that is no txid are not asked about", (await evaluate(`__ui.has("Confirm payment")`)) && asked === "", asked);

  await loseAPayment();
  const kept = await unsettledKept();
  check("what is kept of a lost payment is its txid, by network and first address", kept === `${unsettledKey(ADDRESS)}=${await lostTxid()}`, kept);
}

async function deletingForgetsTheUnknownPayment() {
  await loseAPayment();
  check("a lost payment is on the phone", (await unsettledKept()) !== "");
  await backToHome();
  await lockFromSettings();
  await deleteOnUnlock();
  await until(deleted, "the welcome screen");
  const left = await evaluate(`__store.keys().join()`);
  check("and goes with the wallet", left === "" && (await unsettledKept()) === "", left + (await unsettledKept()));
}

/** From step two: to the review, and confirm it. */
async function confirmNow({ review, heading }) {
  await review();
  await until(`__ui.has(${q(heading)}) || __ui.has("did go out")`, "the review");
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
}
const sentShown = `document.querySelector(".topbar h1")?.textContent === "Sent"`;

// The record is on disk before the payment leaves the phone, and off it before "Sent".
async function broadcastWaitsForTheRecord() {
  for (const send of BOTH_SENDS) {
    await restoreWallet();
    await send.fill();
    await evaluate(`__record.hold = "set"; true`);
    await confirmNow(send);
    await until(`__record.held === 1`, "the record to be written", 5_000).catch(() => {});
    await sleep(500);
    check(`${send.what}: nothing is broadcast while the record is being written`, await evaluate(`__record.held === 1 && __fx.broadcasts.length === 0 && __ui.has("Sending…")`));
    await evaluate(`__record.release(); __record.hold = "removeIf"; true`);
    await until(`__fx.broadcasts.length === 1`, "the broadcast");
    const kept = await evaluate(`__fx.keptAtBroadcast.join()`);
    check("then it is, with the record in the extension's storage and nowhere else", kept === `${unsettledKey(ADDRESS)}=${await lostTxid()}`, kept);
    await until(`__record.held === 1`, "the record to be removed", 5_000).catch(() => {});
    await sleep(200);
    check("it is not said to be sent before the record is gone", await evaluate(`__record.held === 1 && !(${sentShown})`));
    await evaluate(`__record.release(); true`);
    await until(sentShown, "it to go out");
    check("and then nothing is kept", (await unsettledKept()) === "", await unsettledKept());
  }
}

// A note that cannot be saved must not keep anyone from their money.
async function recordThatCannotBeWritten() {
  for (const send of BOTH_SENDS) {
    await restoreWallet();
    await send.fill();
    await evaluate(`__record.fail = "set"; __fx.loseBroadcastReply = true; true`);
    await confirmNow(send);
    await until(`__ui.has("It may still have gone out")`, "the broadcast error");
    check(`${send.what} goes out though its record cannot be written`, (await evaluate(`__fx.broadcasts.length`)) === 1 && (await unsettledKept()) === "", await unsettledKept());
    await ui(`click("Cancel")`).catch(() => {}); // a token's review has closed by itself
    await send.review();
    await until(`__ui.has("did go out") || __ui.has(${q(send.heading)})`, "the answer", 5_000);
    check("and the next Review still asks about it", await evaluate(`__ui.has(${q(send.wentOut)}) && __fx.broadcasts.length === 1`));

    await restoreWallet();
    await send.fill();
    await evaluate(`__record.fail = "removeIf"; true`);
    await confirmNow(send);
    await until(`${sentShown} || !!${errorText}`, "it to go out");
    check("a record that cannot be removed does not make a sent one look failed", await evaluate(`${sentShown} && !${errorText}`), await evaluate(errorText));
  }
}

// An amount edited during that look-up is the one the review shows, and the one sent.
async function amountEditedDuringRecheckIsSent() {
  await openFtSend(ryan(REG("ryan", D)));
  await ui(`fill("To", "ryan.rxd")`);
  await until(`__ui.has("Both lookups agree")`, "the lookup");
  await sendNext();
  await ui(`fill(${q(AMOUNT)}, "400")`);
  await evaluate(`__fx.nameDelay = 800; true`);
  await reviewTransfer();
  await until(checkingButton, "the re-check");
  await ui(`fill(${q(AMOUNT)}, "300")`);
  await until(`__ui.has("Confirm token transfer")`, "the token review");
  check("the review shows the amount as edited", await evaluate(`${tokenReviewText}.includes("300 units") && !${tokenReviewText}.includes("400")`), await evaluate(tokenReviewText));
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Token transaction broadcast")`, "the transfer to go out");
  check("and that is what is sent", (await evaluate(`__fx.broadcasts.length`)) === 1 && (await broadcastPays(ftScript(D, FT_REF), 300)));
  check("with the other 700 back", await broadcastPays(ftScript(ADDRESS, FT_REF), 700));
  const kept = await evaluate(`__fx.keptAtBroadcast.join()`);
  check("part of a balance too is remembered before the server receives it", kept === `${unsettledKey(ADDRESS)}=${await lostTxid()}`, kept);
}

// The amount can still be typed while the name is looked up again, so it is checked once more at the end.
async function wrongAmountDuringRecheckOpensNoReview() {
  for (const [typed, said] of [["", "Enter a whole number of base units"], ["5000", "You hold 1,000 of this token"]]) {
    await openFtSend(ryan(REG("ryan", D)));
    await ui(`fill("To", "ryan.rxd")`);
    await until(`__ui.has("Both lookups agree")`, "the lookup");
    await sendNext();
    await ui(`fill(${q(AMOUNT)}, "400")`);
    await evaluate(`__fx.nameDelay = 800; true`);
    await reviewTransfer();
    await until(checkingButton, "the re-check");
    await ui(`fill(${q(AMOUNT)}, ${q(typed)})`);
    await until(`!${checkingButton}`, "the re-check to end");
    check(
      `an amount changed to "${typed}" during the re-check opens no review, and step two says why`,
      await evaluate(`!__ui.has("Confirm token transfer") && ${stepMarked} === "Step 2 of 3: How much" && ${errorText} === ${q(said)}`),
      await evaluate(errorText),
    );
    check("and nothing is sent", (await evaluate(`__fx.broadcasts.length`)) === 0);
  }
}

// The balance can still change while the review is open.
async function amountIsCheckedAgainAtConfirm() {
  await openFtSend();
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await ui(`fill(${q(AMOUNT)}, "400")`);
  await reviewedTransfer();
  await sleep(1_200); // past the watcher's settle window, so the push counts
  const before = await evaluate(`__fx.count("blockchain.scripthash.get_history")`);
  await evaluate(`__fx.dropFt(); __fx.serverPush(); true`);
  await until(`__fx.count("blockchain.scripthash.get_history") > ${before}`, "a background re-scan to start");
  await until(`performance.now() - __fx.lastRequestAt > 800`, "the re-scan to end", 30_000);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`!!${errorText} || __ui.has("Token transaction broadcast")`, "the refusal");
  check(
    "more than the balance is refused at Confirm too, back on step two",
    await evaluate(`${errorText} === "You hold 0 of this token" && ${stepMarked} === "Step 2 of 3: How much"`),
    await evaluate(errorText),
  );
  check("and nothing is sent", (await evaluate(`__fx.broadcasts.length`)) === 0);
}

async function tokenExplorerLinkFailureIsShown() {
  await openTokenSendWithNames({});
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await reviewedTransfer();
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Token transaction broadcast")`, "the transfer to go out");
  await evaluate(`__fx.failOpenUrl = true; true`);
  await ui(`click("View on explorer")`);
  await sleep(300);
  check("a link no app can open says so for a token too", (await evaluate(errorText)) === "No tab could be opened", await evaluate(errorText));
}

/** The script of scripts/flow/recipient-mount.tsx, built as the app is. */
async function recipientMount() {
  const { output } = await build({
    logLevel: "error",
    build: { write: false, rolldownOptions: { input: "scripts/flow/recipient-mount.tsx", output: { codeSplitting: false } } },
  });
  return output.find((file) => file.type === "chunk").code;
}

// No screen can edit To while a review looks the name up again: To is on step one,
// and going there gives the review up. The look-up's own guard is a second line of
// defence, so it is asked directly, on a page that holds only the To field.
async function editDuringLookupIsNotUnchanged() {
  const mount = await recipientMount();
  try {
    replaced = [[/^\/assets\/popup-.*\.js$/, () => mount]];
    await page.send("Page.navigate", { url: APP_URL });
    await until(`!!window.__recipient`, "the To field");
    await evaluate(`__fx.names = ${q(ryan(REG("ryan", D)))}; true`);
    await ui(`fill("To", "ryan.rxd")`);
    await until(`__ui.has("Both lookups agree")`, "the lookup");
    // The answers are the same both times: only the edit can make the difference.
    const unchanged = (edit) =>
      evaluate(`(() => {
        __fx.nameDelay = 300;
        const asked = __recipient.confirmUnchanged();
        ${edit}
        return asked;
      })()`);
    check("the second look-up finds a name left alone unchanged", (await unchanged("")) === true);
    check(
      "but not one edited while it ran, even back to the same text",
      (await unchanged(`__ui.fill("To", "ryan.rx"); __ui.fill("To", "ryan.rxd");`)) === false,
    );
    await ui(`fill("To", ${q(D)})`);
    await until(`__ui.has("Address looks valid")`, "the address");
    check(
      "nor an address edited after the render that is asked",
      await evaluate(`(async () => {
        const shown = __recipient;
        const before = await shown.confirmUnchanged();
        __ui.fill("To", ${q(O)});
        return before === true && (await shown.confirmUnchanged()) === false;
      })()`),
    );
  } finally {
    replaced = [];
  }
}

async function tokenStepsFitASmallPhone() {
  await sendAndProve(8, "__fx.addFt()");
  await popupSize();
  try {
    await openTokenSendForm(1);
    const [p0, , p2, p3, p4, p5] = PAID;
    check("token Send offers the same recent recipients", (await evaluate(recentOffered)) === pays(p5, p4, p3, p2, p0), await evaluate(recentOffered));
    await ui(`fill("To", ${q(`radiant:${D}?amount=2.5`)})`);
    await ui(`click(${q(`Pay ${p4} again`)})`);
    check(
      "tapping one fills To, and the note about a link's amount goes",
      (await evaluate(fieldValue("To"))) === p4 && !(await evaluate(`__ui.has("was not used") || ${nextDisabled}`)),
    );
    await stepFits("token, who");
    await sendNext();
    await ui(`fill(${q(AMOUNT)}, "400")`);
    await stepFits("token, how much");
    await reviewedTransfer();
    await stepFits("token, review");
  } finally {
    await popupSize();
  }
}

// K1: a re-scan that was running when the wallet locked used to put the whole
// session back, mnemonic included.
async function lockDuringBackgroundRescan() {
  await restoreWallet();
  await openSettingsPage("security");
  await sleep(1_200); // past the watcher's settle window, so the push counts
  await evaluate(`__fx.delay = 250; true`);
  const before = await evaluate(`__fx.count("blockchain.scripthash.get_history")`);
  await evaluate(`__fx.serverPush(); true`);
  await until(
    `__fx.count("blockchain.scripthash.get_history") > ${before}`,
    "a background re-scan to start",
  );
  await ui(`click("Lock wallet now")`);
  await until(`__ui.has("Welcome back")`, "the unlock screen");
  await until(`performance.now() - __fx.lastRequestAt > 1500`, "the re-scan to end", 30_000);
  check(
    "locking during a background re-scan keeps the wallet locked",
    await evaluate(`__ui.has("Welcome back") && !__ui.has("Total balance")`),
  );
  const open = await evaluate(`__fx.openSockets()`);
  check("no server connection stays open after locking", open === 0, `${open} open`);
}

// K1, second half: an older re-scan, finishing after a coin-type switch, used
// to put the old address set back while the vault held the new one.
async function rescanDoesNotUndoCoinTypeSwitch() {
  await restoreWallet();
  await openSettingsPage("wallet");
  await sleep(1_200); // past the watcher's settle window
  await evaluate(`__fx.slowHashes = new Set(${q(ADDRESS_SET_512)}); __fx.slowDelay = 2_500; true`);
  const before = await evaluate(`__fx.count("blockchain.scripthash.get_history")`);
  await evaluate(`__fx.serverPush(); true`);
  await until(
    `__fx.count("blockchain.scripthash.get_history") > ${before}`,
    "a background re-scan to start",
  );
  await ui(`click("Switch address set…")`);
  await until(`__ui.has("Switch to m/44'/0'?")`, "the switch sheet");
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Switch")`);
  await until(`__ui.has("BIP44 m/44'/0'/0'")`, "the switch to finish");
  await until(`performance.now() - __fx.lastRequestAt > 4000`, "the older re-scan to end", 60_000);
  check(
    "an older re-scan does not undo a coin-type switch",
    await evaluate(`__ui.has("BIP44 m/44'/0'/0'")`),
  );
}

// Minor: the words of the recovery phrase could be selected and copied. (Android's
// other half, the phrase leaving before screenshots are allowed again, has no
// counterpart: a browser popup cannot block screenshots.)
async function phraseLeavesBeforeProtection() {
  await restoreWallet();
  await openSettingsPage("security");
  await ui(`click("Show recovery phrase")`);
  await until(`__ui.has("Confirm passphrase")`, "the passphrase prompt");
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Reveal")`);
  await until(`!!document.querySelector(".seed-grid")`, "the phrase");
  const select = await evaluate(`getComputedStyle(document.querySelector(".seed-grid")).userSelect`);
  check("the recovery phrase cannot be selected", select === "none", select);
}

// Minor: the page's start-up check stayed armed, so any later error replaced
// the wallet with a stack trace.
async function lateErrorKeepsTheWallet() {
  await restoreWallet();
  await evaluate(`setTimeout(() => Promise.reject(new Error("late failure")), 0); true`);
  await sleep(300);
  check(
    "a later unhandled error leaves the wallet on screen",
    await evaluate(`__ui.has("Total balance") && !__ui.has("failed to start")`),
  );
}

// Minor: there was no Content-Security-Policy. An extension page gets its policy
// from the manifest, not from a meta element, and this suite serves every page
// with that policy.
async function contentSecurityPolicy() {
  await restoreWallet();
  check(
    "the page has a Content-Security-Policy",
    typeof CSP === "string" && CSP.includes("script-src 'self'") && !(await evaluate(`!!document.querySelector('meta[http-equiv="Content-Security-Policy"]')`)),
    String(CSP),
  );
  await openReceive();
  await goBack();
  for (const name of SETTINGS_PAGES) await openSettingsPage(name);
  // cbor-x probes for eval when it loads (try { Function("") }) and uses its
  // eval-free decoder when the policy refuses, so that one refusal is expected.
  const seen = await evaluate(
    `__fx.cspViolations.filter((v) => !v.startsWith("script-src eval ")).join(" | ")`,
  );
  check("the app itself breaks no rule of it", seen === "", seen);
  const connectSrc = CSP.split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src"));
  check(
    "the policy lets the app reach the two name-lookup hosts",
    connectSrc ===
      "connect-src 'self' wss: https://api.coingecko.com https://api.coinpaprika.com https://rxdexplorer.com https://radiantcore.org",
    String(connectSrc),
  );
  check(
    "eval is refused",
    await evaluate(`__fx.cspViolations.some((v) => v.startsWith("script-src eval "))`),
  );
  await evaluate(`(() => {
    const script = document.createElement("script");
    script.textContent = "window.__injected = true";
    document.body.appendChild(script);
    return true;
  })()`);
  check("an injected inline script does not run", await evaluate(`window.__injected !== true`));
}

// Minor: deleting the wallet left preferences, server lists, the price cache
// and the token cache, which shows what the wallet held.
async function deleteWalletLeavesNothing() {
  await restoreWallet();
  await openSettingsPage("security");
  // A setting the user changed, stored in the browser.
  await ui(`click("15 min")`);
  await sleep(200);
  const before = await evaluate(`__store.keys().join(", ")`);
  await deleteInSettings();
  await until(deleted, "the welcome screen");
  const left = await evaluate(`__store.keys().join(", ")`);
  check("deleting the wallet leaves nothing of it on the device", before.includes("rxd.session.timeoutMs") && left === "", `before: ${before}; after: ${left}`);
}

// Minor: "View on explorer" did nothing when the link could not be opened.
async function explorerLinkFailureIsShown() {
  await restoreWallet();
  await openSend();
  await ui(`fill("To", ${q(DESTINATION)})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Transaction broadcast")`, "the payment to go out");
  await ui(`click("View on explorer")`);
  await sleep(300);
  const opened = await evaluate(`__fx.tabs`);
  check("View on explorer opens the payment in a new tab, on the explorer", q(opened) === q([`https://radiantexplorer.com/tx/${await lostTxid()}`]), q(opened));
  await evaluate(`__fx.failOpenUrl = true; true`);
  await ui(`click("View on explorer")`);
  await sleep(300);
  check("a link no app can open says so", (await evaluate(errorText)) === "No tab could be opened", await evaluate(errorText));
}

/** The words of the recovery phrase on screen, in order. */
const SHOWN_WORDS = `[...document.querySelectorAll(".seed-word")].map((el) =>
  [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim())`;

// K6: every visit to Create made a new phrase, so words written down on a first
// pass stopped matching, and a checkbox was the only backup check.
async function createKeepsPhraseAndChecksBackup() {
  await page.send("Page.navigate", { url: APP_URL });
  await until(`document.readyState === "complete" && !!window.__ui`, "the app to load");
  await wipe();
  await page.send("Page.reload");
  await until(`__ui.has("Create a new wallet")`, "the welcome screen");
  await ui(`click("Create a new wallet")`);
  await until(`!!document.querySelector(".seed-word")`, "the recovery phrase");
  const first = await evaluate(SHOWN_WORDS);
  await goBack();
  await until(`__ui.has("Create a new wallet")`, "the welcome screen");
  await ui(`click("Create a new wallet")`);
  await until(`!!document.querySelector(".seed-word")`, "the recovery phrase");
  const second = await evaluate(SHOWN_WORDS);
  check(
    "going back to Create shows the same phrase",
    first.length === 12 && first.join(" ") === second.join(" "),
  );
  await evaluate(`document.querySelector('input[type="checkbox"]').click(); true`);
  await ui(`click("Continue")`);
  await until(`__ui.has("Check your backup")`, "the backup check");
  const asked = await evaluate(
    `[...document.querySelectorAll(".field label")].map((l) => l.textContent.trim())`,
  );
  const positions = asked.map((label) => Number(label.replace(/\D/g, "")) - 1);
  for (const [i, label] of asked.entries()) {
    // Each answer is another word of the phrase, so the check must use positions.
    await ui(`fill(${q(label)}, ${q(first[(positions[i] + 1) % 12])})`);
  }
  await ui(`click("Continue")`);
  await until(`!!document.querySelector(".error")`, "wrong words to be refused");
  check(
    "the backup check refuses words in the wrong places",
    asked.length >= 3 && (await evaluate(`__ui.has("Check your backup")`)),
    asked.join(", "),
  );
  for (const [i, label] of asked.entries()) {
    await ui(`fill(${q(label)}, ${q(first[positions[i]].toUpperCase() + " ")})`);
  }
  await ui(`click("Continue")`);
  await until(`__ui.has("Protect this wallet")`, "the passphrase step");
}

// K7: the splash screen replaced Unlock while connecting, so a failed unlock
// came back with no message at all.
async function offlineUnlockSaysWhy() {
  await restoreWallet();
  await openSettingsPage("security");
  await ui(`click("Lock wallet now")`);
  await until(`__ui.has("Welcome back")`, "the unlock screen");
  await evaluate(`__fx.failConnect = true; true`);
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Unlock")`);
  await until(`!!document.querySelector(".error")`, "a reason on the unlock screen", 30_000);
  check(
    "an unlock that cannot connect says why",
    await evaluate(`__ui.has("Welcome back") && /reach|offline/i.test(document.body.textContent)`),
  );
}

// K7: setup that could not connect went back to the welcome screen with the
// vault already saved, and a second Create replaced it.
async function offlineSetupKeepsWallet() {
  await restoreWallet("", { offline: true });
  await until(`__ui.has("Welcome back")`, "the unlock screen", 30_000);
  check(
    "setup that cannot connect lands on Unlock and says the wallet is saved",
    await evaluate(`__ui.has("Your wallet is saved") && !__ui.has("Create a new wallet")`),
  );
}

// N5: the chain check's result outlived a lock for up to five minutes, so the
// next session could show the previous one's "Chain verified".
async function chainCheckDoesNotOutliveALock() {
  await restoreWallet(`sessionStorage.setItem("flow.tip", "${CHECKPOINT_HEIGHT}")`);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the chain check to pass");
  await openProof();
  check("the sheet says the chain is verified", await evaluate(`${proofSentence}.startsWith(${q(VERIFIED)})`), await evaluate(proofSentence));
  check(
    "a verified chain still says the balance is not proven",
    await evaluate(`__ui.has("Your balance is what the server reports; it is not proven.")`),
  );
  await ui(`click("Close")`);
  await openSettingsPage("security");
  await ui(`click("Lock wallet now")`);
  await until(`__ui.has("Welcome back")`, "the unlock screen");
  await evaluate(`__fx.tip = 300000; true`); // now the server is behind the checkpoint
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Unlock")`);
  await until(`__ui.has("Total balance")`, "the home screen");
  await until(`__ui.has("Could not verify the chain")`, "a fresh chain check after unlocking", 15_000);
  check(
    "after a lock the chain is checked again, not carried over",
    !(await evaluate(`__ui.has("Chain verified")`)),
  );
}

// N5: a failed chain check was faint hint text, worded as if balances were
// proven whenever it passed.
async function chainFailureIsAnError() {
  await restoreWallet(); // the server's tip is behind the checkpoint
  await until(`__ui.has("Could not verify the chain")`, "the chain check line");
  check(
    "a failed chain check shows as a warning, not a hint, and says nothing is proven",
    await evaluate(`[...document.querySelectorAll(".notice.warn")].some((e) => e.querySelector("strong").textContent === "Not verified" &&
      e.textContent.includes("Could not verify the chain") && e.textContent.includes("Nothing here is proven"))`),
  );
}

// N3: a failed request during a scan read as "no money here", so a server
// that dropped mid-scan made the wallet look empty.
async function failedRefreshKeepsBalance() {
  await restoreWallet();
  await sleep(1_200); // past the watcher's settle window, so the push counts
  await evaluate(`__fx.failHistory = true; __fx.serverPush(); true`);
  await until(`__ui.has("Couldn't refresh")`, "the failed refresh to show", 15_000);
  check(
    "a failed refresh keeps the last balance",
    await evaluate(`document.querySelector(".balance-amount").textContent.startsWith("10")`),
    await evaluate(`document.querySelector(".balance-amount").textContent`),
  );
}

// The date of a historical transaction must be visible on a phone. It was not:
// `.row .sub` is nowrap + ellipsis, and at phone width the transaction id
// filled the line, so " · 17 Dec" was cut to "…" and the row showed no date.
async function activityDateIsVisible() {
  await restoreWallet();
  await until(`__ui.has("Total balance")`, "the home screen");
  await until(`!!document.querySelector(".sub-time")`, "the activity row's date");
  await popupSize();
  try {
    await sleep(250);
    const row = await evaluate(`(() => {
      const when = document.querySelector(".sub-time");
      if (!when) return { found: false };
      const sub = when.closest(".sub");
      const r = when.getBoundingClientRect();
      const s = sub.getBoundingClientRect();
      return {
        found: true,
        text: when.textContent.trim(),
        clipped: when.scrollWidth > when.clientWidth + 1,
        inRow: r.width > 0 && r.right <= s.right + 1,
      };
    })()`);
    check(
      "a historical row says when it happened",
      row.found && /\d/.test(row.text ?? ""),
      row.text ?? "",
    );
    check("the date is not cut off on a row as wide as the popup", row.found && !row.clipped && row.inRow);
  } finally {
    await popupSize();
  }
}

/** From the home screen to the unlock screen. */
async function lockFromSettings() {
  await openSettingsPage("security");
  await ui(`click("Lock wallet now")`);
  await until(`__ui.has("Welcome back")`, "the unlock screen");
}

// Minor: Enter twice on Unlock opened two sessions, and the first one's
// connection stayed open after the wallet locked.
async function doubleEnterOpensOneSession() {
  await restoreWallet();
  await lockFromSettings();
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await evaluate(`(() => {
    const input = document.querySelector("input[type=password]");
    for (let i = 0; i < 2; i++) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    return true;
  })()`);
  await until(`__ui.has("Total balance")`, "the home screen");
  await until(`performance.now() - __fx.lastRequestAt > 1500`, "start-up requests to end", 30_000);
  await lockFromSettings();
  await sleep(300);
  const open = await evaluate(`__fx.openSockets()`);
  check("Enter twice opens one session: nothing stays open after locking", open === 0, `${open} open`);
}

// Minor: an unlock whose first scan failed left its connection open behind the
// unlock screen, reconnecting for good.
async function failedUnlockClosesConnection() {
  await restoreWallet();
  await lockFromSettings();
  await sleep(300);
  await evaluate(`__fx.failHistory = true; true`);
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Unlock")`);
  await until(`!!document.querySelector(".error")`, "the unlock to fail");
  await sleep(300);
  const open = await evaluate(`__fx.openSockets()`);
  check("a failed unlock leaves no connection open", open === 0, `${open} open`);
}

/**
 * Lock from Settings while a cross-check runs, wait out the slow peers, and
 * count the connections still open, and those opened after the lock.
 */
async function lockAndWatchSockets() {
  await openSettingsPage("security");
  // Counted in the same evaluation as the lock, so none can open in between.
  const before = await evaluate(`(() => {
    const n = __fx.sockets.length;
    __ui.click("Lock wallet now");
    return n;
  })()`);
  await until(`__ui.has("Welcome back")`, "the unlock screen");
  await sleep(2_500); // past a slow peer's open and answer, and a next peer's open
  return {
    open: await evaluate(`__fx.openSockets()`),
    opened: (await evaluate(`__fx.sockets.length`)) - before,
  };
}

// Minor: a lock while a cross-check peer was still connecting missed that
// connection, and it stayed open behind the unlock screen.
async function lockWhileCrossCheckConnects() {
  await restoreWallet(`sessionStorage.setItem("flow.peerDelay", "1000")`);
  await until(`__fx.sockets.some((s) => s.peer && s.readyState === 0)`, "a cross-check to start connecting");
  const { open, opened } = await lockAndWatchSockets();
  check("a lock while a cross-check connects leaves no connection open", open === 0, `${open} open`);
  check("and the cross-check opens no other", opened === 0, `${opened} opened after the lock`);
}

// Minor: a lock while a cross-check peer was answering failed its request, and
// the check went on to the next peer.
async function lockWhileCrossCheckAsks() {
  await restoreWallet(`sessionStorage.setItem("flow.peerDelay", "1000")`);
  // Its answer then comes a second later, well after the lock.
  await until(`__fx.sockets.some((s) => s.peer && s.readyState === 1)`, "a cross-check to connect");
  const { open, opened } = await lockAndWatchSockets();
  check("a lock while a cross-check waits for its answer leaves no connection open", open === 0, `${open} open`);
  check("and the cross-check asks no other peer", opened === 0, `${opened} opened after the lock`);
}

// Minor: restore had no field for a BIP39 passphrase or an account, so a wallet
// made with either looked empty.
async function restoreWithBip39PassphraseAndAccount() {
  await restoreWallet("", { advanced: { bip39Passphrase: "TREZOR", account: 1 } });
  await openReceive();
  const expected = HDWallet.fromMnemonic(MNEMONIC, {
    network: "mainnet",
    passphrase: "TREZOR",
    account: 1,
  }).deriveKey(0).address;
  await until(`__ui.has(${q(expected)}) || __ui.has(${q(ADDRESS)})`, "the receive address");
  check("the restored wallet derives with its BIP39 passphrase and account", await evaluate(`__ui.has(${q(expected)})`));
  // It is stored, so the next unlock opens the same wallet.
  await goBack();
  await lockFromSettings();
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Unlock")`);
  await until(`__ui.has("Total balance")`, "the home screen");
  await openReceive();
  await until(`__ui.has(${q(expected)}) || __ui.has(${q(ADDRESS)})`, "the receive address");
  check("and unlocking again opens that same wallet", await evaluate(`__ui.has(${q(expected)})`));
}

// Minor: there was no way to change the passphrase.
async function changePassphrase() {
  const next = "another flow passphrase";
  await restoreWallet();
  await openSettingsPage("security");
  await ui(`click("Change passphrase…")`);
  await until(`__ui.has("Current passphrase")`, "the passphrase sheet");
  await ui(`fill("Current passphrase", ${q(PASSPHRASE)})`);
  await ui(`fill("New passphrase", ${q(next)})`);
  await ui(`fill("Repeat new passphrase", ${q(next)})`);
  await ui(`click("Change")`);
  await until(`__ui.has("Passphrase changed")`, "the change to finish");
  await ui(`click("Lock wallet now")`);
  await until(`__ui.has("Welcome back")`, "the unlock screen");
  await ui(`fill("Passphrase", ${q(next)})`);
  await ui(`click("Unlock")`);
  await until(`__ui.has("Total balance") || !!document.querySelector(".error")`, "the unlock");
  check("the new passphrase unlocks the wallet", await evaluate(`__ui.has("Total balance")`));
}

/** On the Names page, the hint under the name-lookups button, while lookups are on. */
const lookupHint = `[...${settingsControls("Names")}.querySelectorAll("button")].find((b) => b.textContent === "Turn off name lookups").nextElementSibling.textContent`;

// 1.6: name lookups can be switched off in Settings.
async function nameLookupSwitch() {
  await restoreWallet();
  await openSettingsPage("names");
  check("the hint names both lookup hosts", await evaluate(`__ui.has("rxdexplorer.com and radiantcore.org")`));
  const hint = await evaluate(lookupHint);
  check(
    "with Show my names on, the hint covers the names it finds",
    hint.includes("for each name Show my names finds") && !hint.includes("only when you enter a name"),
    hint,
  );
  await ui(`click("Turn off name lookups")`);
  check("switching off stores 0", (await evaluate(`__store.getItem("rxd.names.lookups")`)) === "0");
  check("the button now offers to turn them on", await evaluate(`__ui.has("Turn on name lookups")`));
  await ui(`click("Turn on name lookups")`);
  check("switching on stores 1", (await evaluate(`__store.getItem("rxd.names.lookups")`)) === "1");
}

/** The hint under Show my names, while the names are off. */
const NAMES_OFF_HINT =
  "Nothing is asked and no name is shown. Turning this on sends your used addresses and your current receive address to rxdexplorer.com.";

// 1.7: the wallet's own names can be switched off in Settings.
async function showMyNamesSwitch() {
  await restoreWallet();
  const names = await settingsSection("Names");
  const buttons = await evaluate(
    `[...${names}.querySelectorAll("button")].map((b) => b.textContent).join()`,
  );
  check("Names has a second button, Hide my names", buttons === "Turn off name lookups,Hide my names", buttons);
  const hint = (label) =>
    evaluate(`[...${names}.querySelectorAll("button")].find((b) => b.textContent === ${q(label)}).nextElementSibling.textContent`);
  const on = await hint("Hide my names");
  check(
    "the hint says what is sent",
    on.includes("your used addresses") &&
      on.includes("your current receive address") &&
      on.includes("sees those addresses together") &&
      on.includes("again as the wallet refreshes") &&
      on.includes("both see which names your wallet holds"),
    on,
  );
  await ui(`click("Hide my names")`);
  check("switching off stores 0", (await evaluate(`__store.getItem("rxd.names.showMine")`)) === "0");
  check("the button now offers to show them", await evaluate(`__ui.has("Show my names")`));
  const off = await hint("Show my names");
  check("the hint says nothing is asked, and what turning it on sends", off === NAMES_OFF_HINT, off);
  const entered = await evaluate(lookupHint);
  check("with Show my names off, a lookup happens only for a typed name", entered.includes("only when you enter a name"), entered);
  await ui(`click("Turn off name lookups")`);
  const unused = "Name lookups are off, so this does nothing.";
  const offBoth = await hint("Show my names");
  check("and that it does nothing with lookups off", offBoth === `${NAMES_OFF_HINT} ${unused}`, offBoth);
  await ui(`click("Show my names")`);
  check("switching on stores 1", (await evaluate(`__store.getItem("rxd.names.showMine")`)) === "1");
  const onUnused = await hint("Hide my names");
  check("on with lookups off says it does nothing too", onUnused === `${on} ${unused}`, onUnused);
  await ui(`click("Turn on name lookups")`);
  check("with lookups back on the sentence goes", (await hint("Hide my names")) === on);
}

// 1.7: after a scan, the wallet asks which names its addresses hold.
const NEXT = wallet.deriveKey(1).address;
const OWN_ADDRESSES = [0, 1].flatMap((change) => wallet.deriveRange(0, 25, change).map((key) => key.address));
const OTHER_FIRST = HDWallet.fromMnemonic(OTHER_MNEMONIC, { network: "mainnet" }).deriveKey(0).address;
const HELD = { [ADDRESS]: [OWNED("ryan", ADDRESS, ADDRESS)] };
const RYAN_HELD = ryan(REG("ryan", ADDRESS, { owner: ADDRESS }));
const asked = () => evaluate(`__fx.ownedRequests.map((r) => r.addresses)`);
const lookups = () => evaluate(`__fx.nameRequests.length`);
const forgetRequests = `__fx.ownedRequests = []; __fx.nameRequests = []; __fx.fetched = []`;
const askedOnce = () => until(`__fx.ownedRequests.length > 0`, "the names request");

/** Give the fake servers their names and forget the requests made so far. */
const serveNames = (owned, delay = 0) =>
  evaluate(`__fx.owned = ${q(owned)}; __fx.names = ${q(RYAN_HELD)}; __fx.nameDelay = ${delay}; ${forgetRequests}; true`);

async function unlock() {
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Unlock")`);
  await until(`__ui.has("Total balance")`, "the home screen");
}

/** Lock, then unlock with these answers waiting for the first check. */
async function unlockWithNames(owned = HELD, delay = 0) {
  await lockFromSettings();
  await serveNames(owned, delay);
  await unlock();
}

/** Refresh from Home, and wait for the scan to be on screen. */
async function refreshScan() {
  const count = `__fx.count("blockchain.scripthash.get_history")`;
  const before = await evaluate(count);
  await openProof();
  await ui(`click("Refresh")`);
  await until(`${count} > ${before} && !document.querySelector("#busy-title")`, "the re-scan to end", 30_000);
  await ui(`click("Close")`);
  await sleep(500);
}

async function namesAreAskedAfterScan() {
  await restoreWallet();
  await unlockWithNames();
  await until(`__fx.nameRequests.length === 2`, "both lookups of the held name");
  await until(`${nameLine} !== null`, "the name line");
  await sleep(500); // time for a request that must not come
  check("Home counts the name found after unlock", (await evaluate(nameLine)) === ONE_NAME, String(await evaluate(nameLine)));
  const sent = await asked();
  check("one names request after unlock", sent.length === 1, q(sent));
  check("it asks the Receive address first, and the used one", sent[0]?.join() === [NEXT, ADDRESS].join(), q(sent));
  const names = await evaluate(`__fx.nameRequests.slice().sort().join()`);
  check("the held name is looked up at both sources", names === "radiantcore.org/ryan,rxdexplorer.com/ryan", names);
  const urls = await evaluate(`[...__fx.fetched, ...__fx.ownedRequests.map((r) => r.url), ...__fx.nameRequests]`);
  check(
    "no URL holds an address of the wallet",
    urls.length > 0 && !urls.some((url) => OWN_ADDRESSES.some((address) => url.includes(address))),
    q(urls),
  );
}

async function newWalletAsksOneAddress() {
  await restoreWallet("", { mnemonic: OTHER_MNEMONIC });
  await askedOnce();
  await sleep(500);
  const sent = await asked();
  check("a wallet with no used address asks once, for one address", q(sent) === q([[OTHER_FIRST]]), q(sent));
  check("and looks nothing up", (await lookups()) === 0);
}

/** `key` off: nothing is asked. Back on, it is; off and on again forgets when it last asked. */
async function offAsksNoNames(key, turnOff, turnOn) {
  await restoreWallet(`__store.setItem(${q(key)}, "0")`);
  await unlockWithNames();
  await sleep(1_000);
  await refreshScan();
  check("switched off, no names request", (await asked()).length === 0);
  check("and no lookup", (await lookups()) === 0);
  await openSettingsPage("names");
  await ui(`click(${q(turnOn)})`);
  await backHome();
  await refreshScan();
  check("switched on, one names request", (await asked()).length === 1, q(await asked()));
  await openSettingsPage("names");
  await ui(`click(${q(turnOff)})`);
  await ui(`click(${q(turnOn)})`);
  await sleep(500);
  check("off and on again asks again at once", (await asked()).length === 2, q(await asked()));
}

const namesSwitchOffAsksNobody = () => offAsksNoNames("rxd.names.showMine", "Hide my names", "Show my names");
const lookupsOffAsksNoNames = () => offAsksNoNames("rxd.names.lookups", "Turn off name lookups", "Turn on name lookups");

async function namesAreNotAskedAgainAtOnce() {
  await restoreWallet();
  await unlockWithNames();
  await until(`__fx.nameRequests.length === 2`, "the first check");
  await refreshScan();
  await evaluate(`${skewClock(8 * 60_000)}; true`);
  await refreshScan();
  check("no second request inside 10 minutes", (await asked()).length === 1, q(await asked()));
  await evaluate(`${skewClock(3 * 60_000)}; true`);
  await refreshScan();
  check("after 10 minutes it asks again", (await asked()).length === 2, q(await asked()));
}

// Final review A2: a push can scan while the app is in the background.
async function hiddenAppAsksNoNames() {
  await restoreWallet();
  await unlockWithNames();
  await until(`__fx.nameRequests.length === 2`, "the first check");
  await sleep(1_200); // past the watcher's settle window, so the push counts
  const before = await evaluate(`__fx.count("blockchain.scripthash.get_history")`);
  // Past the 10 minutes, so that only being hidden can hold the check back.
  await evaluate(`${skewClock(11 * 60_000)}; __fx.setVisible(false); __fx.serverPush(); true`);
  await until(`__fx.count("blockchain.scripthash.get_history") > ${before}`, "a background re-scan to start");
  await until(`performance.now() - __fx.lastRequestAt > 1500`, "the re-scan to end", 30_000);
  check("a scan while hidden asks for no names", (await asked()).length === 1, q(await asked()));
  check("though the wallet is still unlocked", await evaluate(`__ui.has("Total balance")`));
  await evaluate(`__fx.setVisible(true); true`);
  await refreshScan();
  check("the next scan while visible asks", (await asked()).length === 2, q(await asked()));
}

async function failedNamesCheckWaitsAMinute() {
  await restoreWallet();
  await unlockWithNames({ [ADDRESS]: "down" });
  await askedOnce();
  await refreshScan();
  check("a failed check is not retried at once", (await asked()).length === 1, q(await asked()));
  await evaluate(`${skewClock(61_000)}; true`);
  await refreshScan();
  check("it is retried after a minute, not 10", (await asked()).length === 2, q(await asked()));
  check("no error is shown", !(await evaluate(`__ui.has("Couldn't refresh")`)));
}

async function lockStopsTheNamesCheck() {
  await restoreWallet();
  await unlockWithNames(HELD, 5_000);
  await askedOnce();
  await lockFromSettings();
  // Counted from the lock, so a slow machine cannot fail this falsely.
  const atLock = await lookups();
  await sleep(5_500);
  check("a check in flight at lock makes no lookup afterwards", (await lookups()) === atLock, String(await lookups()));
  await serveNames(HELD, 4_000);
  await unlock();
  await askedOnce();
  await lockFromSettings();
  await serveNames({});
  await unlock();
  await sleep(500);
  check("the next unlock asks again, though a check was running", (await asked()).length === 1, q(await asked()));
}

async function twoScansOneNamesCheck() {
  await restoreWallet();
  await unlockWithNames(HELD, 4_000);
  await askedOnce();
  await refreshScan();
  await refreshScan();
  check("scans during a check start no other", (await asked()).length === 1, q(await asked()));
  await until(`__fx.nameRequests.length === 2`, "the running check to go on", 10_000);
  await sleep(4_500);
  await refreshScan();
  check("and its result stands", (await asked()).length === 1, q(await asked()));
}

async function anotherWalletIsAskedAfresh() {
  await restoreWallet();
  // A coin-type switch changes the wallet without a lock or a reload.
  await unlockWithNames(HELD, 5_500);
  await askedOnce();
  await openSettingsPage("wallet");
  await ui(`click("Switch address set…")`);
  await until(`__ui.has("Switch to m/44'/0'?")`, "the switch sheet");
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Switch")`);
  await until(`__ui.has("BIP44 m/44'/0'/0'")`, "the switch to finish");
  // Counted from the switch, so a slow machine cannot fail this falsely.
  const atSwitch = await lookups();
  await sleep(500);
  const switched = await asked();
  check(
    "a coin-type switch asks for the new addresses at once",
    switched.length === 2 && switched[1].length === 1 && !OWN_ADDRESSES.includes(switched[1][0]),
    q(switched),
  );
  await sleep(6_000);
  check("and drops the check of the old ones", (await lookups()) === atSwitch, String(await lookups()));
}

// 1.7: the names on Home and Receive.
/** What Home says under the balance: how many names pay the wallet, never which. */
const ONE_NAME = "1 name pays this wallet";
const homeNamesNone = () =>
  evaluate(`__ui.has("Total balance") && !/ryan|alice|zed|\\.rxd/.test(document.querySelector("#root").innerHTML)`);
/** Home's name line, or null. */
const nameLine = `(document.querySelector(".name-line")?.textContent ?? null)`;
const nameLineLabel = `(document.querySelector(".name-line")?.getAttribute("aria-label") ?? null)`;
const pageText = `document.querySelector(".content").textContent`;
const NAME_HEADING = "Or get paid by name";
const SAME_ADDRESS =
  "A name always pays the same address, so people who pay it can see each other's payments. The address above is new each time.";
const SENT_BY_OTHERS = "Anyone can send a name to your wallet. Hand out only a name you registered yourself.";
const ENDED = "This name's registration has ended.";
const RENEW = "Lumen cannot renew names yet.";
const IN_GRACE = "This name has expired and is in its 30 day grace period.";
/** Receive's card for a name that pays this wallet. */
const nameCard = (name) =>
  `[...document.querySelectorAll(".own-name")].find((c) => c.querySelector(".title")?.textContent === ${q(name)})`;
const cardText = (name) => evaluate(`${nameCard(name)}?.textContent ?? ""`);

/** The first address holds these: [label, where it pays, extra fields of both answers]. */
const holding = (...held) => ({
  owned: { [ADDRESS]: held.map(([label, target = ADDRESS, extra]) => OWNED(label, ADDRESS, target, extra)) },
  names: Object.fromEntries(
    held.map(([label, target = ADDRESS, extra]) => {
      const answer = REG(label, target, { owner: ADDRESS, ...extra });
      return [label, { "rxdexplorer.com": answer, "radiantcore.org": answer }];
    }),
  ),
});

/**
 * Lock, unlock holding these, and wait until every one of them was looked up and
 * Home shows its name line; with `onHome` false, long enough for one to appear.
 */
async function unlockHolding({ owned, names }, onHome = true) {
  await lockFromSettings();
  await evaluate(`__fx.owned = ${q(owned)}; __fx.names = ${q(names)}; __fx.nameDelay = 0; ${forgetRequests}; true`);
  await unlock();
  await until(
    `__fx.ownedRequests.length > 0 && __fx.nameRequests.length === ${2 * Object.keys(names).length}`,
    "the names check",
  );
  if (onHome) await until(`${nameLine} !== null`, "the name line");
  else await sleep(500);
}

/** Keep what gets copied where the check can read it. */
const catchClipboard = () =>
  evaluate(`navigator.clipboard.writeText = async (text) => { window.__copied = text; }; true`);

/** Remember whether any of `texts` is on screen at any point from now on; an earlier watch ends. */
const watchFor = (...texts) =>
  evaluate(`(() => {
    window.__seen = false;
    const look = () => {
      // Not in the sheet's sentence, which names the block as a lit line does, whatever the line is.
      const text = document.body.textContent.replace(document.querySelector(".proof-sentence")?.textContent ?? "", "");
      if (${q(texts)}.some((t) => text.includes(t))) window.__seen = true;
    };
    window.__watch?.disconnect();
    (window.__watch = new MutationObserver(look)).observe(document.body, { subtree: true, childList: true, characterData: true });
    look();
    return true;
  })()`);

async function homeShowsTheCount() {
  await restoreWallet();
  await unlockHolding(holding(["ryan"]));
  check("Home says one name pays the wallet", (await evaluate(nameLine)) === ONE_NAME, String(await evaluate(nameLine)));
  check("and never which", await homeNamesNone());
  check(
    "as a button under the balance",
    await evaluate(`!!document.querySelector(".balance-card button:has(.balance-amount) ~ button.name-line")`),
  );
  const height = await evaluate(`document.querySelector(".name-line").getBoundingClientRect().height`);
  check("at least 44 px tall", height >= 44, String(height));
  check("announced as a way to Receive", (await evaluate(nameLineLabel)) === `${ONE_NAME}. Open Receive.`, String(await evaluate(nameLineLabel)));
  await evaluate(`document.querySelector(".name-line")?.click(); true`);
  check("tapping it opens Receive", await evaluate(`__ui.has("Receive RXD")`));
}

async function homeCountsTheNames() {
  await restoreWallet();
  await unlockHolding(holding(["ryan"], ["zed"], ["alice"]));
  const line = await evaluate(nameLine);
  check("Home counts three names", line === "3 names pay this wallet", String(line));
  check("and names none of them", await homeNamesNone());
  const label = await evaluate(nameLineLabel);
  check("and says so to a screen reader", label === "3 names pay this wallet. Open Receive.", String(label));
  await openReceive();
  await catchClipboard();
  const titles = await evaluate(`[...document.querySelectorAll(".own-name .title")].map((t) => t.textContent).join()`);
  check("Receive has one row a name", titles === "alice.rxd,ryan.rxd,zed.rxd", titles);
  await evaluate(`${nameCard("ryan.rxd")}?.querySelector("button").click(); true`);
  await until(`window.__copied !== undefined`, "the copy");
  check("Copy name copies the name of its own row", (await evaluate(`window.__copied`)) === "ryan.rxd");
}

async function receiveListsTheName() {
  await restoreWallet();
  await unlockHolding(holding(["ryan"]));
  await openReceive();
  await catchClipboard();
  const text = await evaluate(pageText);
  check("Receive has the heading", text.includes(NAME_HEADING), text);
  const card = await cardText("ryan.rxd");
  check("and the name's row", card.includes("ryan.rxd"), card);
  check("with the address it pays, in full", card.includes(`Pays ${ADDRESS}, an address in this wallet.`), card);
  const until2028 = await evaluate(
    `new Date(1836648000 * 1000).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })`,
  );
  check("and until when it is registered", card.includes(`Registered until ${until2028}`), card);
  check("a far expiry has no warning", !card.includes(RENEW) && !card.includes(IN_GRACE), card);
  check("the sentence on reuse, then the one on names sent by others", text.includes(SAME_ADDRESS + SENT_BY_OTHERS), text);
  const nameButtonLabel = `${nameCard("ryan.rxd")}?.querySelector("button").getAttribute("aria-label")`;
  const copyLabel = await evaluate(nameButtonLabel);
  check("Copy name is announced with its name", copyLabel === "Copy ryan.rxd", String(copyLabel));
  await ui(`click("Copy name")`);
  await until(`window.__copied !== undefined && __ui.has("Copied")`, "the copy");
  const copiedLabel = await evaluate(nameButtonLabel);
  check("and that it was copied is announced too", copiedLabel === "Copied ryan.rxd", String(copiedLabel));
  const copied = await evaluate(`window.__copied`);
  check("Copy name puts exactly the name on the clipboard", copied === "ryan.rxd", String(copied));
  check("the QR code is of the fresh address", (await evaluate(`document.querySelector(".qr-wrap img").alt`)) === NEXT);
  check("the address box holds the fresh address", (await evaluate(`document.querySelector(".address-box").textContent`)) === NEXT);
  const first = await evaluate(
    `[...document.querySelector(".content").children].slice(0, 3).map((e) => e.className + ":" + (e.tagName === "BUTTON" ? e.textContent : "")).join()`,
  );
  check("they and Copy address still come first", first === "qr-wrap:,address-box:,btn primary:Copy address", first);
  await ui(`click("Copy address")`);
  await until(`window.__copied !== "ryan.rxd"`, "the second copy");
  check("Copy address copies the fresh address", (await evaluate(`window.__copied`)) === NEXT);
  await until(`${nameButtonLabel} === "Copy ryan.rxd"`, "the button to offer the copy again");
  check(
    "the names come before the derivation path",
    text.indexOf(NAME_HEADING) > text.indexOf("Copy") && text.indexOf(SAME_ADDRESS) < text.indexOf("Derivation path"),
    text,
  );
}

async function noExpiryNoDate() {
  await restoreWallet();
  await unlockHolding(holding(["ryan", ADDRESS, { expires: undefined }]));
  await openReceive();
  const card = await cardText("ryan.rxd");
  check(
    "with no expiry known, the name can be copied and nothing is said on dates",
    card === `ryan.rxdCopy namePays ${ADDRESS}, an address in this wallet.`,
    card,
  );
}

async function receiveWarnsBeforeExpiry() {
  await restoreWallet();
  /** An expiry `days` whole days and an hour from now. */
  const inDays = (days) => ({ expires: Math.floor(Date.now() / 1000) + days * 86_400 + 3_600 });
  await unlockHolding(
    holding(
      ["soon", ADDRESS, inDays(12)],
      ["today", ADDRESS, inDays(0)],
      ["one", ADDRESS, inDays(1)],
      ["edge29", ADDRESS, inDays(29)],
      ["edge30", ADDRESS, inDays(30)],
      ["late", ADDRESS, { ...inDays(-3), status: "grace" }],
    ),
  );
  await openReceive();
  const soon = await cardText("soon.rxd");
  check("12 days ahead is said", soon.includes(`Expires in 12 days. ${RENEW}`), soon);
  const today = await cardText("today.rxd");
  check("under a day reads Expires today", today.includes(`Expires today. ${RENEW}`), today);
  const one = await cardText("one.rxd");
  check("one day is singular", one.includes(`Expires in 1 day. ${RENEW}`), one);
  const edge29 = await cardText("edge29.rxd");
  check("29 days ahead is said", edge29.includes(`Expires in 29 days. ${RENEW}`), edge29);
  const edge30 = await cardText("edge30.rxd");
  check("30 days ahead is not", edge30.includes("Registered until") && !edge30.includes(RENEW), edge30);
  const late = await cardText("late.rxd");
  check("a name in grace says so, and only that", late.includes(IN_GRACE) && !late.includes(RENEW), late);
}

// A name that expires while Receive is open is in grace, without any scan.
async function expiryOnReceiveIsGrace() {
  await restoreWallet();
  const expires = Math.floor(Date.now() / 1000) + 30;
  await unlockHolding(holding(["ryan", ADDRESS, { expires }]));
  await openReceive();
  await until(`performance.now() - __fx.lastRequestAt > 1500`, "start-up requests to end");
  const scans = await evaluate(`__fx.count("blockchain.scripthash.get_history")`);
  const before = await cardText("ryan.rxd");
  // A slow machine may get here after the expiry: then only what follows is checked.
  if (Date.now() < (expires - 2) * 1000) {
    check("before its expiry the name can be copied", before.includes("Copy name") && before.includes("Expires today."), before);
  }
  await watchFor(ENDED);
  await until(`__ui.has(${q(IN_GRACE)}) || Date.now() > ${(expires + 5) * 1000}`, "the expiry", 45_000);
  const after = await cardText("ryan.rxd");
  check("at its expiry it says grace, and can still be copied", after.includes("Copy name") && after.includes(IN_GRACE), after);
  check("with no scan in between", (await evaluate(`__fx.count("blockchain.scripthash.get_history")`)) === scans);
  // Copying redraws Receive alone, which reads the clock again.
  await catchClipboard();
  await ui(`click("Copy name")`);
  await until(`__ui.has("Copied")`, "the copy");
  check("and never that its registration has ended", (await evaluate(`window.__seen`)) === false);
}

// Final review A1: past its expiry and not in grace, a name is no way to be paid.
async function endedNameIsNotOffered() {
  await restoreWallet();
  const ended = ["old", ADDRESS, { expires: Math.floor(Date.now() / 1000) - 3_600 }];
  await unlockHolding(holding(ended), false);
  check("an ended name is not on Home", (await evaluate(nameLine)) === null, String(await evaluate(nameLine)));
  await openReceive();
  const row = `Pays ${ADDRESS}, an address in this wallet.`;
  const card = await cardText("old.rxd");
  check("Receive says it has ended, and nothing on dates", card === `old.rxd${row}${ENDED}`, card);
  check("with no copy button", await evaluate(`!!${nameCard("old.rxd")} && !${nameCard("old.rxd")}.querySelector("button")`));
  const text = await evaluate(pageText);
  check("and alone it is not under the heading", !text.includes(NAME_HEADING) && !text.includes(SENT_BY_OTHERS), text);
  await backHome();
  await unlockHolding(holding(ended, ["ryan"]));
  const line = await evaluate(nameLine);
  check("beside a paying name, Home counts that one only", line === ONE_NAME, String(line));
  await openReceive();
  check("and Receive still says it has ended", (await cardText("old.rxd")).includes(ENDED));
  const buttons = await evaluate(`[...document.querySelectorAll(".own-name button")].map((b) => b.getAttribute("aria-label")).join()`);
  check("and offers only the other to copy", buttons === "Copy ryan.rxd", buttons);
}

async function heldElsewhereIsSaid() {
  await restoreWallet();
  await unlockHolding(holding(["shop", OTHER_FIRST]), false);
  check("a name paying elsewhere is not on Home", (await evaluate(nameLine)) === null);
  await openReceive();
  await until(`!!document.querySelector(".held-name")`, "the row of the held name");
  const row = await evaluate(`document.querySelector(".held-name")?.textContent ?? ""`);
  check(
    "Receive says where it pays",
    row === `You hold shop.rxd, but it pays ${OTHER_FIRST}, which is not in this wallet. Payments to it do not arrive here.`,
    row,
  );
  check("with no copy button", await evaluate(`!document.querySelector(".held-name button") && !__ui.has("Copy name")`));
  const text = await evaluate(pageText);
  check(
    "and no heading or sentence under it",
    !text.includes(NAME_HEADING) && !text.includes(SAME_ADDRESS) && !text.includes(SENT_BY_OTHERS),
    text,
  );
  await backHome();
  // "abc" sorts before "ryan": Home must not count it.
  await unlockHolding(holding(["abc", OTHER_FIRST], ["ryan"]));
  const line = await evaluate(nameLine);
  check("beside a paying name, Home counts that one only", line === ONE_NAME, String(line));
  await openReceive();
  const both = await evaluate(pageText);
  check(
    "and Receive has the paying name, then the other",
    both.includes(NAME_HEADING) && both.indexOf(SAME_ADDRESS) < both.indexOf("You hold abc.rxd"),
    both,
  );
}

async function nothingShownWithoutNames() {
  await restoreWallet();
  await unlockHolding(holding(), false);
  check("no name line on Home", (await evaluate(nameLine)) === null);
  await openReceive();
  const text = await evaluate(pageText);
  check(
    "no heading, sentence, row or copy button on Receive",
    !text.includes(NAME_HEADING) && !text.includes(SAME_ADDRESS) && !text.includes(".rxd") && !text.includes("Copy name"),
    text,
  );
}

async function disagreementShowsNothing() {
  await restoreWallet();
  const held = holding(["ryan"]);
  held.names.ryan["radiantcore.org"] = REG("ryan", DESTINATION, { owner: ADDRESS });
  await unlockHolding(held, false);
  check("no name line when the sources disagree", (await evaluate(nameLine)) === null);
  check("and nothing about it on Home", !(await evaluate(`/ryan|\\.rxd/.test(document.body.textContent)`)));
  await openReceive();
  const text = await evaluate(pageText);
  check(
    "no section and no error on Receive",
    !text.includes(NAME_HEADING) && !text.includes("ryan") && !(await evaluate(`!!document.querySelector(".error")`)),
    text,
  );
}

async function longNameFits() {
  const long = "a".repeat(63);
  const fits = `document.documentElement.scrollWidth <= innerWidth`;
  await restoreWallet();
  await popupSize();
  try {
    await unlockHolding(holding([long], ["b".repeat(63), OTHER_FIRST], ["ryan"]));
    check("the screen is the popup's 400 wide", (await evaluate(`innerWidth`)) === POPUP.width);
    check("Home counts the names", (await evaluate(nameLine)) === "2 names pay this wallet", String(await evaluate(nameLine)));
    check("and does not scroll sideways", await evaluate(fits));
    await openReceive();
    check("Receive shows the long name whole", (await cardText(`${long}.rxd`)).includes(`${long}.rxd`));
    check(
      "wrapped inside its row",
      await evaluate(`((card, other) => card.querySelector(".title").offsetHeight > 1.5 * other.querySelector(".title").offsetHeight)(${nameCard(`${long}.rxd`)}, ${nameCard("ryan.rxd")})`),
    );
    check(
      "with its Copy button whole and on screen",
      await evaluate(`((r, b) => r.left >= 0 && r.right <= ${POPUP.width} && b.scrollWidth <= b.clientWidth)(...((b) => [b.getBoundingClientRect(), b])(${nameCard(`${long}.rxd`)}.querySelector("button")))`),
    );
    check(
      "no row is wider than the screen",
      await evaluate(`[...document.querySelectorAll(".own-name, .own-name *, .held-name")].every((e) => e.getBoundingClientRect().right <= ${POPUP.width} && e.scrollWidth <= e.clientWidth + 1)`),
    );
    check("and Receive does not scroll sideways", await evaluate(fits));
  } finally {
    await popupSize();
  }
}

async function nameStaysThroughAFailedCheck() {
  await restoreWallet();
  await unlockHolding(holding(["ryan"]));
  check("the name is counted", (await evaluate(nameLine)) === ONE_NAME, String(await evaluate(nameLine)));
  await evaluate(`${skewClock(11 * 60_000)}; __fx.owned = ${q({ [ADDRESS]: "down" })}; true`);
  await refreshScan();
  check("the finder was asked again", (await asked()).length === 2, q(await asked()));
  check("the name stays through the failed check", (await evaluate(nameLine)) === ONE_NAME, String(await evaluate(nameLine)));
  // On to 63 minutes.
  for (const minutes of [24, 37, 50, 63]) {
    await evaluate(`${skewClock(13 * 60_000)}; true`);
    await refreshScan();
    const line = await evaluate(nameLine);
    if (minutes === 50) check("still there 50 minutes after it was confirmed", line === ONE_NAME, String(line));
    if (minutes === 63) check("gone once that was over 60 minutes ago", line === null, String(line));
  }
  check("with the wallet still unlocked", await evaluate(`__ui.has("Total balance")`));
}

async function lockingDropsTheName() {
  await restoreWallet();
  await unlockHolding(holding(["ryan"]));
  check("the name is counted", (await evaluate(nameLine)) === ONE_NAME, String(await evaluate(nameLine)));
  await lockFromSettings();
  await serveNames({}, 1_000);
  await watchFor("pays this wallet", "ryan.rxd");
  await unlock();
  await askedOnce();
  await sleep(1_500);
  check("after a lock there is no name line", (await evaluate(nameLine)) === null);
  check("nor was there one, or the old name, at any time", (await evaluate(`window.__seen`)) === false);
}

async function anotherWalletShowsNoOldName() {
  await restoreWallet();
  await unlockHolding(holding(["ryan"]));
  check("the name is counted", (await evaluate(nameLine)) === ONE_NAME, String(await evaluate(nameLine)));
  await openSettingsPage("wallet");
  await ui(`click("Switch address set…")`);
  await until(`__ui.has("Switch to m/44'/0'?")`, "the switch sheet");
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await evaluate(`__fx.nameDelay = 2000; __fx.ownedAnswers = 0; true`);
  await watchFor("pays this wallet", "ryan.rxd");
  await ui(`click("Switch")`);
  await until(`__ui.has("BIP44 m/44'/0'/0'")`, "the switch to finish");
  await backHome();
  check("the other wallet's Home has no name line", (await evaluate(nameLine)) === null);
  await until(`__fx.ownedRequests.some((r) => !r.addresses.includes(${q(ADDRESS)}))`, "the other wallet's own request");
  check("also once it has asked for its own names", (await evaluate(nameLine)) === null);
  await openReceive();
  check("and its Receive has no name", !(await evaluate(`__ui.has(".rxd")`)));
  await until(`__fx.ownedAnswers === 1`, "the answer to that request");
  await sleep(500);
  check("nor once that was answered", !(await evaluate(`__ui.has(".rxd")`)));
  await backHome();
  check("and Home still counts none", (await evaluate(nameLine)) === null);
  check("the first wallet's name was at no time on screen, nor counted", (await evaluate(`window.__seen`)) === false);
}

async function switchingOffRemovesTheName() {
  await restoreWallet();
  await unlockHolding(holding(["ryan"]));
  await openReceive();
  const qr = await evaluate(`document.querySelector(".qr-wrap img").src`);
  check("Receive shows the section", await evaluate(`__ui.has(${q(NAME_HEADING)})`));
  await backHome();
  for (const [off, on] of [
    ["Hide my names", "Show my names"],
    ["Turn off name lookups", "Turn on name lookups"],
  ]) {
    check(`before "${off}" the line is there`, (await evaluate(nameLine)) === ONE_NAME, String(await evaluate(nameLine)));
    await openSettingsPage("names");
    await ui(`click(${q(off)})`);
    await backHome();
    check(`"${off}" removes the line at once`, (await evaluate(nameLine)) === null);
    await openReceive();
    check(`and the section`, !(await evaluate(`__ui.has(${q(NAME_HEADING)}) || __ui.has("ryan.rxd")`)));
    check(`and the QR code is the same`, (await evaluate(`document.querySelector(".qr-wrap img").src`)) === qr);
    await backHome();
    await openSettingsPage("names");
    await ui(`click(${q(on)})`);
    await backHome();
    await until(`!!document.querySelector(".name-line")`, "the name to come back");
  }
}

// Owner decision A2: with no choice made, the wallet does not send its addresses
// to rxdexplorer.com unasked while it uses another operator's server.
const OTHER_SERVER = "electrumx2.radiant4people.com:50022";
const DEFAULT_SERVER = "rxdexplorer.com";
const useServer = (host) => `__store.setItem("rxd.wallet.preferredServer", ${q(`wss://${host}`)})`;
const storedChoice = `__store.getItem("rxd.names.showMine")`;
/** Whether the wallet's own connection is to this server: the Network page must be open. */
const inUse = (host) =>
  `!!${serverRow(host)}?.querySelector("button.primary") && !document.querySelector(".sheet-backdrop")`;
const serverRow = (host) =>
  `[...document.querySelectorAll(".server-row")].find((r) => r.querySelector(".server-url").textContent.includes(${q(host)}))`;

async function otherServerAsksNoNames() {
  await restoreWallet(useServer(OTHER_SERVER));
  await sleep(1_000);
  check("nothing is asked on the first open", (await asked()).length === 0, q(await asked()));
  await unlockWithNames();
  await sleep(1_000);
  await refreshScan();
  check("nothing is stored", (await evaluate(storedChoice)) === null);
  check("on another operator's server, no names request", (await asked()).length === 0, q(await asked()));
  check("and no lookup", (await lookups()) === 0);
  check("no name line on Home", (await evaluate(nameLine)) === null);
  await openReceive();
  check("no name on Receive", !(await evaluate(`__ui.has(".rxd") || __ui.has(${q(NAME_HEADING)})`)));
  await backHome();
  await openSettingsPage("network");
  check("the wallet is on that server", await evaluate(inUse(OTHER_SERVER)));
  const names = await settingsSection("Names");
  const hint = await evaluate(
    `[...(${names}?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Show my names")?.nextElementSibling.textContent ?? ""`,
  );
  check("Settings offers Show my names, and says what it sends", hint === NAMES_OFF_HINT, hint);
  await ui(`click("Show my names")`);
  check("pressing it stores 1", (await evaluate(storedChoice)) === "1");
  await askedOnce();
  await backHome();
  await until(`${nameLine} !== null`, "the name line");
  check("and the name is counted", (await evaluate(nameLine)) === ONE_NAME, String(await evaluate(nameLine)));
  await openReceive();
  check("and listed on Receive", (await cardText("ryan.rxd")).includes(`Pays ${ADDRESS}`));
}

async function otherServerAsksWhenChosen() {
  await restoreWallet(`${useServer(OTHER_SERVER)}; __store.setItem("rxd.names.showMine", "1")`);
  await unlockWithNames();
  await askedOnce();
  await until(`${nameLine} !== null`, "the name line");
  check("Show my names chosen: asked on another operator's server too", (await asked()).length === 1, q(await asked()));
  await openSettingsPage("network");
  check("the wallet is on that server", await evaluate(inUse(OTHER_SERVER)));
}

async function switchingServerRemovesTheName() {
  await restoreWallet();
  await unlockHolding(holding(["ryan"]));
  const use = async (host) => {
    await openSettingsPage("network");
    await evaluate(`${serverRow(host)}.querySelector("button").click(); true`);
    await until(inUse(host), `the switch to ${host}`);
  };
  await use(OTHER_SERVER);
  await openSettingsPage("names");
  check("on another operator's server Settings offers Show my names", await evaluate(`__ui.has("Show my names")`));
  await backHome();
  check("the name is no longer counted", (await evaluate(nameLine)) === null);
  await openReceive();
  check("or listed", !(await evaluate(`__ui.has(".rxd")`)));
  await backHome();
  // Past the 10 minutes, so that only the server can hold the check back.
  await evaluate(`${skewClock(11 * 60_000)}; true`);
  await refreshScan();
  check("and no further names request is made", (await asked()).length === 1, q(await asked()));
  await use(DEFAULT_SERVER);
  await backHome();
  await until(`${nameLine} !== null`, "the name to come back");
  check("back on the default server it asks again", (await asked()).length === 2, q(await asked()));
  check("still with nothing stored", (await evaluate(storedChoice)) === null);
}

async function switchingOffStopsTheNamesCheck() {
  for (const off of ["Hide my names", "Turn off name lookups"]) {
    await restoreWallet();
    await unlockWithNames(HELD, 5_000);
    await askedOnce();
    await watchFor("pays this wallet", "ryan.rxd");
    await openSettingsPage("names");
    await ui(`click(${q(off)})`);
    // Counted from the press, so a slow machine cannot fail this falsely.
    const atPress = await lookups();
    await backHome();
    await openReceive();
    await sleep(5_500);
    check(`"${off}" during a check: no lookup after the press`, (await lookups()) === atPress, String(await lookups()));
    await backHome();
    check("and no name appears at any time", (await evaluate(`window.__seen`)) === false);
  }
}

const noButton = (label) => `document.querySelector(${q(`button[aria-label="${label}"]`)}) === null`;

/** Set the phone's own theme; with none, back to the machine's. */
const setPhoneTheme = (scheme) =>
  page.send("Emulation.setEmulatedMedia", { features: scheme ? [{ name: "prefers-color-scheme", value: scheme }] : [] });

/**
 * An expression that moves the page's clock (Date.now) on by `ms`. Timers keep
 * real time. The auto-lock's heartbeat takes a jump of 10 s or more between two
 * of its ticks for a trip to the background, so a jump either lands while the
 * prompt is open (the lock is then held) or stays under 10 s.
 */
const skewClock = (ms) =>
  `(() => { if (window.__skew === undefined) { const real = Date.now; window.__skew = 0; Date.now = () => real() + window.__skew; } window.__skew += ${ms}; return true; })()`;

const locked = `__ui.has("Welcome back")`;

async function homeWithoutScanner() {
  await restoreWallet();
  await sleep(1000);
  const actions = (await homeActions()).join();
  check("Home's actions are Send and Receive", actions === "Send,Receive", actions);
  const places = await barPlaces();
  check("the bar has no Scan without a scanner", places === "home,tokens,activity,settings", places);
}

// 2.0: the bottom bar and the Activity tab.

/** The name of the newest open dialog, or null; throws for a sheet that is not a labelled one. */
const dialogName = () =>
  evaluate(`(() => {
    const open = [...document.querySelectorAll(".sheet")];
    for (const el of open) {
      if (el.getAttribute("role") !== "dialog" || el.getAttribute("aria-modal") !== "true") throw new Error("not a modal dialog: " + el.textContent.slice(0, 60));
    }
    const top = open.at(-1);
    return top ? (document.getElementById(top.getAttribute("aria-labelledby"))?.textContent.trim() ?? "") : null;
  })()`);

/** The heading of the screen, or "Home". */
const screenName = () => evaluate(`__ui.has("Total balance") ? "Home" : (document.querySelector(".topbar h1")?.textContent ?? "")`);

async function barWhereItBelongs() {
  await restoreWallet();
  const lit = () => evaluate(`[...document.querySelectorAll('.tabbar [aria-current="page"]')].map((b) => b.dataset.tab).join()`);
  const onScreen = async (name, place) => {
    check(`${name} has the bar`, (await barPlaces()) === ALL_PLACES, await barPlaces());
    check(`and ${place} is lit`, (await lit()) === place, await lit());
  };
  await onScreen("Home", "home");
  const labels = await evaluate(`[...document.querySelectorAll(".tabbar button")].map((b) => b.getAttribute("aria-label") ?? b.textContent).join()`);
  check("its places are named", labels === "Home,Tokens,Activity,Settings", labels);
  const small = await evaluate(`[...document.querySelectorAll(".tabbar button")].filter((b) => b.offsetWidth < 44 || b.offsetHeight < 44).length`);
  check("each is at least 44 px both ways", small === 0, String(small));
  await openReceive();
  await onScreen("Receive", "home");
  await openTokens();
  await onScreen("Tokens", "tokens");
  check("a tab has no Back arrow", await evaluate(noButton("Back")));
  await evaluate(`document.querySelector(".token-row").click(); true`);
  check("a token's page opens", (await screenName()) === "Token", await screenName());
  await onScreen("a token's page", "tokens");
  await ui(`click("Send token")`);
  check("token Send has no bar", (await screenName()) === "Send token" && (await barPlaces()) === "");
  await goBack();
  await tab("activity");
  check("the Activity tab opens", (await screenName()) === "Activity", await screenName());
  await onScreen("Activity", "activity");
  await openSettings();
  await onScreen("Settings", "settings");
  check("nor has Settings one", await evaluate(noButton("Back")));
  await backHome();
  await openSend();
  check("Send has no bar", (await barPlaces()) === "");
  await backHome();
  await lockFromSettings();
  check("the unlock screen has no bar", (await barPlaces()) === "");
}

/** Focus and press a control as a tap or a keyboard does, and remember it as the opener. */
const pressFocused = (label) =>
  evaluate(`(() => {
    window.__opener = [...document.querySelectorAll("button")].filter((b) => b.textContent.trim() === ${q(label)}).pop();
    __opener.focus();
    __opener.click();
    return true;
  })()`);
const focused = () => evaluate(`((el) => el.id || el.className || el.tagName)(document.activeElement)`);

async function sheetsTakeAndReturnFocus() {
  await restoreWallet(PASSES);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  const inTopSheet = `[...document.querySelectorAll(".sheet")].at(-1)?.contains(document.activeElement) === true`;
  const opens = async (label) => {
    await until(`[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === ${q(label)} && !b.disabled)`, label);
    await pressFocused(label);
    await until(`!!document.querySelector(".sheet")`, `the sheet of "${label}"`);
    check(`"${label}": the focus moves into its sheet`, await evaluate(inTopSheet), await focused());
  };
  const returns = async (label, close) => {
    await close();
    await sleep(100);
    check(`"${label}": and back to it when the sheet closes`, await evaluate(`!document.querySelector(".sheet") && document.activeElement === __opener`), await focused());
  };

  await opens(VERIFIED);
  await evaluate(`window.__line = __opener; __fx.delay = 100; true`);
  await pressFocused("Refresh");
  await until(`!!document.querySelector("#busy-title")`, "the busy sheet");
  check("the busy sheet over it takes the focus", await evaluate(inTopSheet), await focused());
  await until(`!document.querySelector("#busy-title")`, "the refresh to end", 60_000);
  await sleep(100);
  check("and gives it back to Refresh, which was off meanwhile", await evaluate(`document.activeElement === __opener`), await focused());
  await evaluate(`window.__opener = __line; __fx.delay = 5; true`);
  await returns(VERIFIED, () => ui(`click("Close")`));

  for (const [title, label] of [
    ["Wallet", "Switch address set…"],
    ["Network", "Add server"],
    ["Network", "Remove"],
    ["Security", "Show recovery phrase"],
    ["Security", "Change passphrase…"],
  ]) {
    await openSettingsPage(title.toLowerCase());
    await opens(label);
    await returns(label, () => ui(`click("Cancel")`));
  }

  // An opener that is gone by then: nothing to return to, and nothing breaks.
  await openSettingsPage("security");
  await opens("Change passphrase…");
  await evaluate(`__opener.remove(); true`);
  await ui(`click("Cancel")`);
  check("a sheet whose opener is gone just closes", (await dialogName()) === null && (await screenName()) === "Security");
}

/** A text field in focus has the ring every control has, and nothing else changes on it. */
async function fieldFocusShowsOnce() {
  await restoreWallet();
  await openSend();
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true }); // styles as in a window in front
  const drawn = () =>
    evaluate(`((s) => [s.borderColor, s.outlineStyle, s.outlineWidth])(getComputedStyle(document.querySelector(".field input")))`);
  const [border, before] = await drawn();
  await evaluate(`document.querySelector(".field input").focus(); true`);
  await sleep(300); // past any fade
  const [borderThen, ring, width] = await drawn();
  check("a text field in focus has the ring", before === "none" && ring === "solid" && width === "2px", `${before}, ${ring} ${width}`);
  check("and its border stays as it was", borderThen === border, `${border}, ${borderThen}`);
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: false });
}

/** Hold every vault key that is derived from now on, as a slow phone does, until `__key.release()`. */
const holdKeys = `(() => {
  const subtle = crypto.subtle;
  const real = subtle.deriveKey;
  const held = [];
  window.__key = { held, release() { subtle.deriveKey = real; held.splice(0).forEach((go) => go()); } };
  subtle.deriveKey = async (...args) => {
    const key = await real.apply(subtle, args);
    await new Promise((go) => held.push(go));
    return key;
  };
  return true;
})()`;

// An unlock that finished after the sheet was closed put the recovery phrase in
// it, and the next opening showed the phrase without asking for the passphrase.
async function phraseIsAskedForEveryTime() {
  await restoreWallet();
  await openSettingsPage("security");
  const openSheet = async () => {
    await ui(`click("Show recovery phrase")`);
    await until(`!!document.querySelector(".sheet")`, "the phrase sheet");
  };
  for (const [how, close] of [
    ["Cancel", () => ui(`click("Cancel")`)],
    ["a tap beside it", () => ui(`tapBackdrop()`)],
  ]) {
    await openSheet();
    await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
    await evaluate(holdKeys);
    await ui(`click("Reveal")`);
    await until(`__key.held.length === 1`, "the vault to be unlocking");
    check(
      "Reveal says it is under way and takes no second tap",
      await evaluate(`[...document.querySelectorAll(".sheet button")].some((b) => b.textContent === "Revealing…" && b.disabled)`),
    );
    await close();
    check(`${how} closes the phrase sheet while the vault unlocks`, (await dialogName()) === null);
    await evaluate(`__key.release(); true`);
    await sleep(300); // the unlock ends
    check("the unlock that ends then opens nothing", (await dialogName()) === null);
    await openSheet();
    check(
      "and the sheet asks for the passphrase again",
      (await dialogName()) === "Confirm passphrase" && (await evaluate(`!document.querySelector(".seed-grid") && ${fieldValue("Passphrase")} === ""`)),
      String(await dialogName()),
    );
    await ui(`click("Cancel")`);
  }
  await openSheet();
  await ui(`fill("Passphrase", "not the passphrase")`);
  await ui(`click("Reveal")`);
  await until(`__ui.has("Wrong passphrase")`, "the wrong passphrase to be refused");
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Reveal")`);
  await until(`!!document.querySelector(".seed-grid")`, "the phrase");
  check("with the passphrase it shows the phrase", (await evaluate(SHOWN_WORDS)).join(" ") === MNEMONIC);
}

/** The amounts on the rows on screen, joined. */
const rowAmounts = `[...document.querySelectorAll("#activity-rows .value")].map((v) => v.textContent).join()`;
const activityRows = `document.querySelectorAll("#activity-rows .row").length`;

async function activityShowsEveryRow() {
  await restoreWallet();
  await evaluate(`__fx.addPayments(2); true`);
  await refreshScan();
  await until(`${activityRows} === 3`, "Home's newest rows");
  await tab("activity");
  check("Activity shows every loaded row", (await evaluate(activityRows)) === 3, String(await evaluate(activityRows)));
  check("with nothing to unfold", await evaluate(`!document.querySelector("[aria-expanded]")`));
  check("and no count when there are no more", !(await evaluate(`__ui.has("most recent of")`)));

  await restoreWallet();
  await evaluate(`__fx.addPayments(29); true`);
  await refreshScan();
  await until(`${activityRows} === 3`, "Home's rows");
  check("Home shows the newest three of them", (await evaluate(rowAmounts)) === "+0.29,+0.28,+0.27", await evaluate(rowAmounts));
  await ui(`click("See all activity")`);
  check("See all activity opens the Activity tab", (await screenName()) === "Activity", await screenName());
  await until(`${activityRows} > 3`, "the rows");
  check("of a longer history it shows the newest 25", (await evaluate(activityRows)) === 25, String(await evaluate(activityRows)));
  check("and says so with the real numbers", await evaluate(`__ui.has("Showing the 25 most recent of 30")`));
}

async function tabsFitASmallPhone() {
  await restoreWallet();
  await evaluate(`__fx.addPayments(29); true`);
  await refreshScan();
  await popupSize();
  try {
    check(
      "at the popup's 400 px the bar's places are whole and side by side",
      await evaluate(`(() => {
        const places = [...document.querySelectorAll(".tabbar button")];
        const boxes = places.map((b) => b.getBoundingClientRect());
        return places.length === 4 && places.every((b) => b.scrollWidth <= b.clientWidth) &&
          boxes.every((r, i) => r.left >= (boxes[i - 1]?.right ?? 0) && r.right <= ${POPUP.width});
      })()`),
    );
    for (const place of ["home", "tokens", "a token's page", "activity", "settings", "receive"]) {
      if (place === "a token's page") await evaluate(`document.querySelector(".token-row").click(); true`);
      else if (place === "receive") {
        await tab("home");
        await openReceive();
      } else await tab(place);
      if (place === "home" || place === "activity") await until(`${activityRows} > 0`, "the rows");
      check(`${place} starts at its top`, (await evaluate(`scrollY`)) === 0, String(await evaluate(`scrollY`)));
      check(`${place} does not scroll sideways`, await evaluate(`document.documentElement.scrollWidth <= innerWidth`));
      await evaluate(`scrollTo(0, document.documentElement.scrollHeight); true`);
      const [last, bar] = await evaluate(
        `[document.querySelector(".content").lastElementChild.getBoundingClientRect().bottom, Math.min(...[...document.querySelectorAll(".tabbar, .tabbar *")].map((e) => e.getBoundingClientRect().top))]`,
      );
      check(`${place} ends above the bar`, last <= bar, `${last} / ${bar}`);
    }
    await tab("home");
    await openProof();
    check(
      "the sheet behind the line fits as well",
      await evaluate(`((s) => s.scrollWidth <= s.clientWidth && s.getBoundingClientRect().right <= ${POPUP.width})(document.querySelector(".sheet"))`),
    );
  } finally {
    await popupSize();
  }
}

// 2.0: Settings as pages, and the theme.
const SETTINGS_PAGES = ["wallet", "network", "security", "display", "background", "names", "about"];
/** What the list says is inside a page. */
const settingsLine = (name) => evaluate(`document.querySelector('[data-page="${name}"] .settings-inside').textContent`);

async function settingsIsAListOfPages() {
  await restoreWallet();
  await openSettings();
  const list = await evaluate(`[...document.querySelectorAll("[data-page]")].map((b) => [b.dataset.page, b.querySelector(".title").textContent, b.querySelector(".settings-inside").textContent])`);
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const expected = [
    ["wallet", "Wallet", "Balance, next address and address set"],
    ["network", "Network", "Connected to rxdexplorer.com"],
    ["security", "Security", "Passphrase, staying unlocked and the danger zone"],
    ["display", "Display", "USD value, theme and hiding the balance"],
    ["background", "Background updates", "Background updates are on"],
    ["names", "Names", "Name lookups are on"],
    ["about", "About", `Lumen RXD Wallet ${version}`],
  ];
  check("the list has the seven pages, in order, each with a line", q(list) === q(expected), q(list));
  for (const [name, title] of expected) {
    await openSettingsPage(name);
    check(`${title} opens, with a Back arrow`, (await screenName()) === title && !(await evaluate(noButton("Back"))), await screenName());
    await evaluate(`scrollTo(0, document.documentElement.scrollHeight); true`);
    await goBack();
    check("Back returns to the list", (await screenName()) === "Settings" && (await settingsTitles()).length === 7, await screenName());
    await openSettingsPage(name);
    check("it opens at its top", (await evaluate(`scrollY`)) === 0);
    await goBack();
  }
  await openSettingsPage("names");
  await ui(`click("Turn off name lookups")`);
  await tab("settings");
  await sleep(100);
  check("Settings in the bar shows the list, from a page too", (await screenName()) === "Settings", await screenName());
  check("which says that lookups are off now", (await settingsLine("names")) === "Name lookups are off", await settingsLine("names"));
  await openSettingsPage("security");
  await backHome();
  await openSettings();
  check("and after Home it is the list again", (await screenName()) === "Settings");
}

/** Where the servers the user added are stored. */
const CUSTOM_SERVERS_KEY = "rxd.wallet.customServers.v1";

// Being connected to a server the user added proves it works, whichever page is open.
async function connectedServerIsMarkedVerified() {
  const added = "wss://added.example.org:50022";
  await restoreWallet(
    `__store.setItem("rxd.wallet.preferredServer", ${q(added)}); __store.setItem(${q(CUSTOM_SERVERS_KEY)}, ${q(JSON.stringify({ mainnet: [{ url: added, verified: false }] }))})`,
  );
  await openSettings();
  check("the wallet is on the added server", (await settingsLine("network")) === "Connected to added.example.org:50022", await settingsLine("network"));
  await until(`JSON.parse(__store.getItem(${q(CUSTOM_SERVERS_KEY)})).mainnet[0].verified === true`, "the server to be stored as verified", 5_000).catch(() => {});
  check("opening the list marks it verified", JSON.parse(await stored(CUSTOM_SERVERS_KEY)).mainnet[0].verified === true, await stored(CUSTOM_SERVERS_KEY));
  await openSettingsPage("network");
  const row = await evaluate(`${serverRow("added.example.org")}?.textContent ?? ""`);
  check("and its row says so", row.includes("added by you · verified"), row);
}

async function settingsFitASmallPhone() {
  await restoreWallet();
  await popupSize();
  try {
    for (const name of ["the list", ...SETTINGS_PAGES]) {
      if (name === "the list") await openSettings();
      else await openSettingsPage(name);
      check(`${name} does not scroll sideways`, await evaluate(`document.documentElement.scrollWidth <= innerWidth`));
      const small = await evaluate(`[...document.querySelectorAll(".app button, .segments label")]
        .filter((b) => b.offsetWidth < 44 || b.offsetHeight < 44).map((b) => b.textContent + " " + b.offsetWidth + "x" + b.offsetHeight).join()`);
      check("and its controls are at least 44 px both ways", small === "", small);
      await evaluate(`scrollTo(0, document.documentElement.scrollHeight); true`);
      const [last, bar] = await evaluate(
        `[document.querySelector(".content").lastElementChild.getBoundingClientRect().bottom, Math.min(...[...document.querySelectorAll(".tabbar, .tabbar *")].map((e) => e.getBoundingClientRect().top))]`,
      );
      check("and it ends above the bar", last <= bar, `${last} / ${bar}`);
    }
  } finally {
    await popupSize();
  }
}

/** The small buttons no other check measures, and the line's words when lit. */
async function smallButtonsAreLargeEnough() {
  await popupSize();
  const fits = async (where) => {
    const [count, small, wide] = await evaluate(`(() => {
      const all = [...document.querySelectorAll(".btn.small")];
      return [all.length, all.filter((b) => b.offsetWidth < 44 || b.offsetHeight < 44).map((b) => b.textContent + " " + b.offsetWidth + "x" + b.offsetHeight).join(), document.documentElement.scrollWidth > innerWidth];
    })()`);
    check(`${where}: its small buttons are at least 44 px both ways, and fit`, count > 0 && small === "" && !wide, `${count} / ${small} / ${wide}`);
  };
  try {
    await page.send("Page.navigate", { url: APP_URL });
    await until(`document.readyState === "complete" && !!window.__ui`, "the app to load");
    await wipe();
    await page.send("Page.reload");
    await until(`__ui.has("Restore from recovery phrase")`, "the welcome screen");
    await ui(`click("Restore from recovery phrase")`);
    await until(`!!document.querySelector("textarea")`, "the restore screen");
    await fits("Restore");
    await restoreWallet(PASSES);
    await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
    check("the lit line's words fit on one line", await evaluate(`((b) => b.offsetHeight <= 44 && b.scrollWidth <= b.clientWidth)(document.querySelector(".beam-words"))`), await evaluate(`document.querySelector(".beam-words").offsetHeight + " px"`));
    await openTokens();
    await evaluate(`document.querySelector(".token-row").click(); true`);
    await fits("a token's page");
    await backHome();
    await openSend();
    await evaluate(`__fx.names = ${q(ryan(REG("ryan", D), "down"))}; true`);
    await ui(`fill("To", "ryan.rxd")`);
    await until(`__ui.has("Use this address")`, "the single answer");
    await fits("a single answer");
    await restoreWallet();
    await unlockHolding(holding(["ryan"]));
    await openReceive();
    await fits("a name on Receive");
  } finally {
    await popupSize();
  }
}

/** Every control on every screen and sheet, at the popup's size. The pages of Settings are measured above. */
async function everyControlIsLargeEnough() {
  await popupSize();
  const measured = async (where) => {
    const [count, small, wide] = await evaluate(`(() => {
      const all = [...document.querySelectorAll("button, a, textarea, input:not([type=checkbox], [type=radio]), label:has(input)")];
      const name = (b) => (b.getAttribute("aria-label") ?? (b.textContent || b.placeholder || b.type)) + " " + b.offsetWidth + "x" + b.offsetHeight;
      return [all.length, all.filter((b) => b.offsetWidth < 44 || b.offsetHeight < 44).map(name).join(), document.documentElement.scrollWidth > innerWidth];
    })()`);
    check(`${where}: every control is at least 44 px both ways, and fits`, count > 0 && small === "" && !wide, `${count} / ${small} / ${wide}`);
  };
  try {
    await page.send("Page.navigate", { url: APP_URL });
    await until(`document.readyState === "complete" && !!window.__ui`, "the app to load");
    await wipe();
    await page.send("Page.reload");
    await until(`__ui.has("Create a new wallet")`, "the welcome screen");
    await measured("Welcome");
    await ui(`click("Create a new wallet")`);
    await until(`!!document.querySelector(".seed-word")`, "the recovery phrase");
    await measured("the new phrase");
    await evaluate(`document.querySelector("input[type=checkbox]").click(); true`);
    await ui(`click("Continue")`);
    await until(`__ui.has("Check your backup")`, "the backup check");
    await measured("the backup check");
    await goBack();
    await goBack();
    await ui(`click("Restore from recovery phrase")`);
    await until(`!!document.querySelector("textarea")`, "the restore screen");
    await ui(`click("BIP39 passphrase or account…")`);
    await measured("Restore");

    await sendAndProve(5, "__fx.addFt()");
    await tab("home");
    await measured("Home");
    await openProof();
    await measured("the sheet behind the line");
    await ui(`click("Close")`);
    await tab("activity");
    await measured("Activity");
    await openTokens();
    await measured("Tokens");
    await evaluate(`document.querySelector(".token-row").click(); true`);
    await measured("a token's page");
    await openTokenSendForm(1);
    await ui(`fill("To", ${q(D)})`);
    await measured("token Send, who");
    await sendNext();
    await ui(`fill(${q(AMOUNT)}, "250")`);
    await measured("token Send, how much");
    await reviewedTransfer();
    await measured("token Send, review");
    await goBack();
    await goBack();
    await goBack();
    await backHome();
    await openSend();
    await ui(`fill("To", ${q(D)})`);
    await measured("Send, who");
    await sendNext();
    await ui(`fill("Amount (RXD)", "1")`);
    await measured("Send, how much");
    await reviewPayment();
    await until(`__ui.has("Confirm payment")`, "the review");
    await measured("Send, review");
    await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
    await ui(`click("Confirm & send")`);
    await until(`__ui.has("Transaction broadcast") && !document.querySelector(".sheet")`, "the payment to go out");
    await measured("Sent");
    await ui(`click("Done")`);
    await openReceive();
    await measured("Receive");
    for (const [title, label] of [
      ["Wallet", "Switch address set…"],
      ["Network", "Add server"],
      ["Network", "Remove"],
      ["Security", "Show recovery phrase"],
      ["Security", "Change passphrase…"],
      ["Security", "Delete wallet from this browser"],
    ]) {
      await openSettingsPage(title.toLowerCase());
      await until(`[...document.querySelectorAll("button")].some((b) => b.textContent === ${q(label)})`, label);
      await ui(`click(${q(label)})`);
      await sleep(200);
      await measured(`"${label}"`);
      if (await dialogName()) await ui(`click("Cancel")`);
    }
    await lockFromSettings();
    await measured("Unlock");
    await ui(`click("Forgot passphrase?")`);
    await measured("Unlock, deleting");
    await restoreWallet(); // its chain check fails
    await until(`${lineSays} === "Not verified"`, "the failed check");
    await measured("Home with a warning");
  } finally {
    await popupSize();
  }
}

/** Choose a theme on the Display page. */
async function chooseTheme(choice) {
  await openSettingsPage("display");
  await evaluate(`document.querySelector('input[name="theme"][value="${choice}"]').click(); true`);
  // In the extension's storage, and for a fixed theme in the copy public/startup.js reads before the first paint.
  await until(`__store.getItem("rxd.display.theme") === ${q(choice)} && localStorage.getItem("rxd.display.theme") === ${q(choice === "system" ? null : choice)}`, "the choice to be stored");
}

const GROUND = { dark: "rgb(0, 0, 0)", light: "rgb(244, 247, 248)" };
/** The theme everywhere at once: the ground drawn and the theme-color. */
const themeShown = () =>
  evaluate(`(() => {
    const probe = document.createElement("i");
    probe.style.color = document.querySelector('meta[name="theme-color"]').content;
    document.body.append(probe);
    const meta = getComputedStyle(probe).color;
    probe.remove();
    return [getComputedStyle(document.body).backgroundColor, meta].join(" | ");
  })()`);
const themeOf = (theme) => [GROUND[theme], GROUND[theme]].join(" | ");

async function checkTheme(label, theme) {
  await until(`getComputedStyle(document.body).backgroundColor === ${q(GROUND[theme])}`, label, 3_000).catch(() => {});
  await sleep(50); // the theme colour is set just after
  const shown = await themeShown();
  check(`${label}: ${theme} page and theme colour`, shown === themeOf(theme), shown);
}

const chosen = () => evaluate(`[...document.querySelectorAll('input[name="theme"]')].filter((i) => i.checked).map((i) => i.value).join()`);

async function themeIsChosen() {
  try {
    await setPhoneTheme("dark");
    await restoreWallet(LOCK_AT_ONCE);
    await openSettingsPage("display");
    check("the theme is System until one is chosen", (await chosen()) === "system" && (await stored("rxd.display.theme")) === null, await chosen());
    check(
      "the choices are named, in one group",
      await evaluate(`(() => {
        const group = document.querySelector('[role="radiogroup"]');
        return document.getElementById(group.getAttribute("aria-labelledby")).textContent === "Theme" &&
          [...group.querySelectorAll("label")].map((l) => l.textContent).join() === "System,Dark,Light" &&
          group.nextElementSibling.textContent === "System follows the setting on your computer.";
      })()`),
    );
    await checkTheme("System on a dark phone", "dark");
    await setPhoneTheme("light");
    await checkTheme("System follows the phone to light", "light");
    await setPhoneTheme("dark");
    await checkTheme("and back to dark", "dark");

    for (const [choice, phone, theme] of [
      ["light", "dark", "light"],
      ["dark", "light", "dark"],
      ["light", "light", "light"],
      ["dark", "dark", "dark"],
      ["system", "light", "light"],
      ["system", "dark", "dark"],
    ]) {
      const label = `${choice} on a ${phone} phone`;
      await setPhoneTheme(phone);
      await chooseTheme(choice);
      check(`${label}: the choice is lit`, (await chosen()) === choice, await chosen());
      await checkTheme(label, theme);
      await backHome();
      await openReceive();
      const card = await evaluate(`(async () => {
        const img = document.querySelector(".qr-wrap img");
        await img.decode();
        const canvas = Object.assign(document.createElement("canvas"), { width: img.naturalWidth, height: img.naturalHeight });
        const context = canvas.getContext("2d");
        context.drawImage(img, 0, 0);
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        const colours = new Set();
        for (let i = 0; i < data.length; i += 4) colours.add([data[i], data[i + 1], data[i + 2], data[i + 3]].join("/"));
        return [getComputedStyle(img.parentElement).backgroundColor, ...[...colours].sort()].join(" ");
      })()`);
      check(`${label}: the QR code is black on a white card`, card === "rgb(255, 255, 255) 0/0/0/255 255/255/255/255", card);
      const other = phone === "dark" ? "light" : "dark";
      await setPhoneTheme(other);
      await checkTheme(`${label}, the phone turned ${other}`, choice === "system" ? other : theme);
      await setPhoneTheme(phone);
      await checkTheme(`${label}, the phone turned back`, theme);
      await backHome();

      await restartApp();
      const first = await evaluate(`__fx.themeAtFirstPaint`);
      check(`${label}: after a restart the page has it before anything is drawn`, first === (choice === "system" ? null : choice), String(first));
      await checkTheme(`${label}, restarted`, theme);
      const mark = await evaluate(`[...document.querySelectorAll(".brand-mark img")].filter((i) => getComputedStyle(i).display !== "none").map((i) => i.className).join()`);
      check(`${label}: the brand mark is the one for it`, mark === (theme === "light" ? "brand-mark-mono" : "brand-mark-colour"), mark);
      await unlock();
    }

    await chooseTheme("dark");
    await setPhoneTheme("light");
    await checkTheme("with Dark chosen, a phone turning light changes nothing", "dark");

    // An unknown theme, in the setting and in the copy the page reads before it draws.
    await evaluate(`__store.setItem("rxd.display.theme", "sepia"); localStorage.setItem("rxd.display.theme", "sepia"); true`);
    await restartApp();
    await checkTheme("an unknown stored theme is the phone's", "light");
  } finally {
    await setPhoneTheme();
  }
}

// A start that fails shows why, on a screen with its own colours, whatever the theme.
async function failedStartIsReadable() {
  const bundle = /^\/assets\/popup-.*\.js$/;
  const failedStart = async (label, reason) => {
    await page.send("Page.reload", { ignoreCache: true });
    await until(`__ui.has("Lumen RXD Wallet failed to start")`, "the failure screen", 12_000).catch(() => {});
    const shown = await evaluate(`(() => {
      const box = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      const style = getComputedStyle(box);
      return [box.textContent.includes(${q(reason)}), style.color, style.backgroundColor, box.offsetWidth === innerWidth && box.offsetHeight === innerHeight].join(" | ");
    })()`);
    check(`${label}: the reason, light red on near black, over the whole screen`, shown === "true | rgb(255, 154, 154) | rgb(11, 11, 15) | true", shown);
  };
  try {
    for (const [choice, phone] of [["dark", "light"], ["light", "dark"]]) {
      await setPhoneTheme(phone);
      await page.send("Page.navigate", { url: APP_URL });
      await until(`document.readyState === "complete" && !!window.__ui`, "the app to load");
      await wipe(`__store.setItem("rxd.display.theme", ${q(choice)}); localStorage.setItem("rxd.display.theme", ${q(choice)})`);
      replaced = [[bundle, () => `throw new Error("broken at start");`]];
      await failedStart(`${choice}, a bundle that throws`, "broken at start");
      check("with the chosen theme on the page", (await evaluate(`document.documentElement.dataset.theme`)) === choice);
      // startup.js runs in the head, before there is a page to show anything on.
      replaced = [
        [bundle, () => ""],
        [/^\/startup\.js$/, (real) => `${real}\nwindow.dispatchEvent(new ErrorEvent("error", { message: "failed in the head" }));`],
      ];
      await failedStart(`${choice}, an error before the page is parsed`, "failed in the head");
      replaced = [];
    }
  } finally {
    replaced = [];
    await setPhoneTheme();
  }
}

async function deletingForgetsTheTheme() {
  try {
    await setPhoneTheme("dark");
    await restoreWallet();
    await chooseTheme("light");
    await checkTheme("Light on a dark phone", "light");
    await deleteInSettings();
    await until(deleted, "the welcome screen");
    await checkTheme("deleting the wallet returns to System", "dark");
    check(
      "with no theme on the page or stored, nor in the copy the page reads before it draws",
      (await evaluate(`!document.documentElement.hasAttribute("data-theme") && localStorage.getItem("rxd.display.theme") === null`)) && (await stored("rxd.display.theme")) === null,
    );
  } finally {
    await setPhoneTheme();
  }
}

async function balanceHidesFromDisplay() {
  await restoreWallet();
  await openSettingsPage("display");
  const hint = `[...document.querySelectorAll("button")].find((b) => /^(Hide|Show) balance$/.test(b.textContent)).nextElementSibling.textContent`;
  check(
    "Hide balance says what it does",
    (await evaluate(hint)) === "The balance and amounts show as dots until you tap the balance on Home. Remembered in this browser only.",
    await evaluate(hint),
  );
  await ui(`click("Hide balance")`);
  check("it is stored, and the button turns into Show balance", (await stored("rxd.display.hideBalance")) === "1" && (await evaluate(`__ui.has("Show balance")`)));
  await backHome();
  check("Home shows dots", await evaluate(`document.querySelector(".balance-card").textContent.includes("Hidden. Tap to show.")`));
  await openSettingsPage("display");
  await ui(`click("Show balance")`);
  await backHome();
  check("Show balance shows it again", (await evaluate(`!__ui.has("Hidden. Tap to show.")`)) && (await stored("rxd.display.hideBalance")) === null);
}

// 2.0: Home and the line of light.
const PASSES = `sessionStorage.setItem("flow.tip", "${CHECKPOINT_HEIGHT}")`;
/** The line as drawn: its state. */
const lineDrawn = `document.querySelector(".beam").classList[1]`;
const homeText = `document.querySelector(".content").textContent`;
/** What `watchFor` must not see while a reload runs: the line or the rows starting over. */
const STARTING_OVER = ["Checking the chain…", "Loading transaction history…", "No transactions yet"];

async function lineSaysWhatHolds() {
  await restoreWallet(`${PASSES}; sessionStorage.setItem("flow.peerDelay", "1500")`);
  const line = async (drawn, words) => {
    const got = await evaluate(`[${lineDrawn}, ${lineSays}]`);
    check(`the line is ${drawn}: ${words}`, q(got) === q([drawn, words]), q(got));
  };
  await line("checking", "Checking the chain…");
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  await line("verified", VERIFIED);
  check("then Home has no warning", !(await evaluate(`/Not verified|Couldn't|disagree/.test(${homeText})`)));

  await evaluate(`__fx.peerDelay = 0; __fx.peerTip = ${CHECKPOINT_HEIGHT + 9}; true`);
  await refreshScan();
  await until(`${lineSays} === "Servers disagree"`, "the other tip");
  await line("off", "Servers disagree");
  check(
    "with the whole notice on Home",
    await evaluate(`${homeText}.includes("Server disagreement. This server's chain tip is 9 blocks away from an independent operator. Confirmation counts shown here may be unreliable — switch servers in Settings before trusting them.")`),
  );
  await watchFor(VERIFIED, ...STARTING_OVER);
  await refreshScan();
  check("it stays so, with its rows, through a reload", !(await evaluate(`window.__seen`)));
  await evaluate(`__fx.peersDown = true; true`);
  await watchFor(VERIFIED, ...STARTING_OVER);
  await refreshScan();
  await line("off", "Servers disagree");
  check(
    "and with nobody left to compare with, the notice stays too",
    !(await evaluate(`window.__seen`)) && (await evaluate(`${homeText}.includes("Server disagreement. This server's chain tip is 9 blocks away")`)),
  );
  await evaluate(`__fx.peersDown = false; true`);

  await evaluate(`__fx.peerTip = null; true`);
  await refreshScan();
  await until(`${lineSays} === ${q(VERIFIED)}`, "the servers to agree");
  await watchFor("Servers disagree", "Not ", ...STARTING_OVER);
  await refreshScan();
  check("a verified line stays lit, with its rows, through a reload", !(await evaluate(`window.__seen`)));

  await evaluate(`__fx.failHistory = true; true`);
  await refreshScan();
  await line("off", "Not refreshed");
  check(
    "with the whole notice on Home",
    await evaluate(`/Couldn't refresh: .+\\. The balance shown is from the last refresh that worked\\./.test(${homeText})`),
  );
  check("and the rows stay", (await evaluate(activityRows)) === 1, String(await evaluate(activityRows)));
}

// The wallet reloads its history every minute, whatever is on screen.
async function activityStaysThroughAReload() {
  await restoreWallet(PASSES);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  await evaluate(`__fx.addPayments(3); true`);
  await refreshScan();
  await lockFromSettings();
  await watchFor("Loading transaction history…");
  await evaluate(`__fx.delay = 40; true`);
  await unlock();
  await tab("activity");
  await until(`${activityRows} === 4`, "the first load");
  check("the first load after an unlock says it is loading", await evaluate(`window.__seen`));
  await sleep(1_500); // past the watcher's settle window, so the push counts
  const rows = `document.querySelector("#activity-rows")?.textContent`;
  /** Reload with Activity on screen; whether its rows were gone at any point. */
  const reload = async (drop) => {
    const count = `__fx.count("blockchain.scripthash.get_history")`;
    const before = await evaluate(count);
    await watchFor(...STARTING_OVER);
    await evaluate(`__fx.scanned = false; __fx.dropReload = ${q(drop)}; __fx.serverPush(); true`);
    await until(`${count} > ${before} && __fx.scanned`, "the scan");
    await until(`performance.now() - __fx.lastRequestAt > 1000`, "the reload to end", 30_000);
    return evaluate(`window.__seen`);
  };
  const shown = await evaluate(rows);
  check("a reload leaves Activity's rows on screen", !(await reload("")) && (await evaluate(rows)) === shown, await evaluate(rows));
  check("so does one whose list of payments fails", !(await reload("list")) && (await evaluate(rows)) === shown, await evaluate(rows));
  check("and one whose payments cannot be read", !(await reload("bodies")) && (await evaluate(rows)) === shown, await evaluate(rows));
  await evaluate(`__fx.addPayments(4); true`);
  await reload("");
  check("the next one that works brings the new rows", (await evaluate(activityRows)) > 4, String(await evaluate(activityRows)));
  await backHome();
  await watchFor(...STARTING_OVER);
  await evaluate(`__fx.dropReload = "bodies"; true`);
  const before = await evaluate(rowAmounts);
  await refreshScan();
  check("Home keeps its rows through a failed reload too", !(await evaluate(`window.__seen`)) && (await evaluate(rowAmounts)) === before, await evaluate(rowAmounts));
}

// The line must not stay lit on checks that no longer run.
async function failedReloadsStillCheck() {
  await restoreWallet(PASSES);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  const reload = async (setup) => {
    await evaluate(`__fx.scanned = false; __fx.dropReload = "list"; ${setup}; true`);
    await refreshScan();
  };
  const missed = `${homeText}.includes("Couldn't reload your activity or compare servers. The activity shown may be out of date or incomplete.")`;
  await reload("");
  check("the list fails but the servers were compared: still verified", (await evaluate(lineSays)) === VERIFIED && !(await evaluate(missed)), await evaluate(lineSays));
  await reload(`__fx.peerTip = ${CHECKPOINT_HEIGHT + 9}`);
  check("a disagreement shows while the list still fails", (await evaluate(lineSays)) === "Servers disagree", await evaluate(lineSays));
  await reload(`__fx.peerTip = null`);
  check("and goes when they agree again", (await evaluate(lineSays)) === VERIFIED, await evaluate(lineSays));
  await reload(`__fx.peersDown = true`);
  check("the list fails and nothing could be compared: not lit", (await evaluate(lineSays)) === "Not refreshed" && (await evaluate(lineDrawn)) === "off", await evaluate(lineSays));
  check("with a notice that says so", await evaluate(missed));
  check("and the rows stay", (await evaluate(activityRows)) === 1);
  await evaluate(`__fx.dropReload = ""; __fx.peersDown = false; true`);
  await refreshScan();
  check("a reload that works lights it again", (await evaluate(lineSays)) === VERIFIED && !(await evaluate(missed)), await evaluate(lineSays));
  await lockFromSettings();
  await evaluate(`__fx.scanned = false; __fx.dropReload = "list"; __fx.peersDown = true; true`);
  await unlock();
  await until(`__ui.has("Couldn't reload your activity")`, "the first load to fail");
  check(
    "a first load that fails has no reload that worked to speak of",
    (await evaluate(activityRows)) === 0 && (await evaluate(missed)) && !(await evaluate(`__ui.has("reload that worked")`)),
    await evaluate(`document.querySelector(".notice").textContent`),
  );
  // The chain check itself: due after five minutes, it runs on the last rows.
  await restoreWallet(PASSES);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  await evaluate(`${skewClock(6 * 60_000)}; true`);
  await reload(`__fx.tip = 300000`);
  await until(`${lineSays} === "Not verified"`, "the chain check on the last rows");
  check("the chain is checked again though the list fails", (await evaluate(activityRows)) === 1);
}

const proofSentence = `document.querySelector(".proof-sentence")?.textContent`;
/** What the sheet behind the line says, from Home. */
async function sheetSays() {
  await openProof();
  const said = await evaluate(proofSentence);
  await ui(`click("Close")`);
  return String(said);
}
const NOT_LOADED = "Couldn't load your activity. The next refresh will try again.";
const NO_HISTORY = "No transactions yet";

// A history that never loaded is not an empty one.
async function historyThatNeverLoaded() {
  for (const { how, drop, sheet } of [
    {
      how: "the server refuses the list, and the other server agrees on the tip",
      drop: "list",
      sheet: `${VERIFIED} — your history could not be loaded, so no payment was checked. Your balance is what the server reports; it is not proven.`,
    },
    { how: "the list cannot be read", drop: "garbled", sheet: "Your history could not be loaded, so no payment was checked." },
  ]) {
    await restoreWallet(PASSES);
    await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
    await lockFromSettings();
    await evaluate(`__fx.scanned = false; __fx.dropReload = ${q(drop)}; true`);
    await watchFor(NO_HISTORY, VERIFIED);
    await unlock();
    await quiet();
    check(`${how}: Home says the activity could not be loaded`, await evaluate(`${homeText}.includes(${q(NOT_LOADED)})`), await evaluate(homeText));
    check("and the line is off: Not refreshed", (await evaluate(lineDrawn)) === "off" && (await evaluate(lineSays)) === "Not refreshed", await evaluate(lineSays));
    const said = await sheetSays();
    check("the sheet says that too, and claims nothing of the payments", said === sheet, said);
    await tab("activity");
    check("so does Activity", await evaluate(`${homeText}.includes(${q(NOT_LOADED)})`), await evaluate(homeText));
    await backHome();
    await evaluate(`__fx.scanned = false; true`);
    await refreshScan();
    check("another refresh that fails changes nothing", await evaluate(`${homeText}.includes(${q(NOT_LOADED)}) && ${lineSays} === "Not refreshed"`), await evaluate(lineSays));
    check("at no point was the wallet said to have no payments, or the line lit", !(await evaluate(`window.__seen`)));
    await evaluate(`__fx.dropReload = ""; true`);
    await refreshScan();
    await until(`${lineSays} === ${q(VERIFIED)}`, "the line to light", 5_000).catch(() => {});
    check(
      "a refresh that loads it brings the rows and lights the line",
      (await evaluate(activityRows)) === 1 && (await evaluate(lineSays)) === VERIFIED && !(await evaluate(`${homeText}.includes(${q(NOT_LOADED)})`)),
      await evaluate(lineSays),
    );
  }
}

async function walletWithoutHistory() {
  await restoreWallet(PASSES, { mnemonic: OTHER_MNEMONIC });
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  check("a wallet with no history says so, with the line lit", await evaluate(`${homeText}.includes(${q(NO_HISTORY)}) && !${homeText}.includes(${q(NOT_LOADED)})`));
  const said = await sheetSays();
  check("and the sheet has nothing to prove yet", said.includes("— nothing confirmed to prove yet. Your balance"), said);
}

// What was known of an empty wallet says nothing once a payment has come.
async function firstPaymentThatDoesNotLoad() {
  for (const [what, drop] of [["refuses the list", "list"], ["refuses the payment", "bodies"], ["sends a list nobody can read", "garbled"]]) {
    await restoreWallet(PASSES);
    await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
    await lockFromSettings();
    await evaluate(`__fx.dropHistory(); true`);
    await unlock();
    await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
    check("the wallet loads whole, with no payments", await evaluate(`${homeText}.includes(${q(NO_HISTORY)})`));
    await evaluate(`${lands(0)}; __fx.scanned = false; __fx.dropReload = ${q(drop)}; true`);
    await refreshScan();
    await quiet();
    check(
      `its first payment comes, and the server ${what}: Home says the activity could not be loaded`,
      await evaluate(`${homeText}.includes(${q(NOT_LOADED)}) && !${homeText}.includes(${q(NO_HISTORY)})`),
      await evaluate(homeText),
    );
    check("and the line is off: Not refreshed", (await evaluate(lineSays)) === "Not refreshed", await evaluate(lineSays));
    const said = await sheetSays();
    check("the sheet says that too", said.startsWith(`${VERIFIED} — your history could not be loaded`), said);
    await tab("activity");
    check("so does Activity", await evaluate(`${homeText}.includes(${q(NOT_LOADED)})`));
    await backHome();
    await evaluate(`__fx.dropReload = ""; true`);
    await refreshScan();
    await quiet();
    check("a refresh that loads it brings the row and lights the line", (await evaluate(activityRows)) === 1 && (await evaluate(lineSays)) === VERIFIED, await evaluate(lineSays));
  }
}

// The first payment into a new wallet: it is proven at the next check, up to five minutes later.
async function firstPaymentWaitsForItsProof() {
  await restoreWallet(PASSES);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  await lockFromSettings();
  await evaluate(`__fx.listTx(${q(CHAIN.fundTxid)}, 0); ${lands(0)}; true`);
  await unlock();
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  let said = await sheetSays();
  check("with only pending payments nothing is confirmed yet", said.includes("— nothing confirmed to prove yet. Your balance"), said);
  await evaluate(`${lands(0, CHECKPOINT_HEIGHT)}; true`);
  await refreshScan();
  said = await sheetSays();
  check("once it confirms it is not proven yet, and not said to be past checking", said.includes("— transactions not proven yet. Your balance"), said);
}

// The transfer did go out, and a re-scan has found the token gone before Review is pressed again.
async function goneTokenStillSettlesTheTransfer() {
  const settled = async (what, drop, gone) => {
    check(`${what} is still there after the lost answer`, !(await evaluate(`__ui.has(${q(gone)})`)));
    await pushReload(drop);
    check("then the wallet finds it gone", await evaluate(`__ui.has(${q(gone)})`), await evaluate(formText));
    await reviewTransfer();
    await until(`${errorText} !== "" || __ui.has("did go out") || __ui.has("Confirm token transfer")`, "the check of the last transfer", 5_000).catch(() => {});
    check(`${what}: Review says that the transfer did go out`, await evaluate(`__ui.has("Your earlier transfer did go out. Nothing new was sent.")`), await evaluate(errorText));
    check("and nothing more was sent", (await evaluate(`__fx.broadcasts.length`)) === 1);
  };
  await loseATransfer();
  await settled("an NFT", `__fx.dropNft()`, "Whole token · 0 RXD inside");
  await openFtSend();
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await ui(`click("Max")`);
  await reviewedTransfer();
  await evaluate(`__fx.loseBroadcastReply = true; true`);
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("It may still have gone out")`, "the broadcast error");
  await evaluate(`__fx.loseBroadcastReply = false; true`);
  await settled("a whole balance", `__fx.dropFt()`, "You hold 0");
}

// Gone, though not with the last transfer: the server has never seen that one.
async function goneTokenForgetsAnUnseenTransfer() {
  await loseATransfer();
  await evaluate(`__fx.broadcasts = []; true`);
  check("the lost transfer is remembered", (await unsettledKept()) !== "");
  await pushReload(`__fx.dropNft()`);
  await reviewTransfer();
  await until(`${errorText} !== "" || __ui.has("did go out") || __ui.has("Confirm token transfer")`, "the next step", 5_000).catch(() => {});
  check(
    "a transfer the server never saw is not said to have gone out: the token is gone, and no review opens",
    await evaluate(`${errorText} === "You no longer hold this token" && ${stepMarked} === ${q(STEP_TWO)} && !__ui.has("did go out") && !__ui.has("Confirm token transfer")`),
    await evaluate(errorText),
  );
  check("and that transfer is forgotten", (await unsettledKept()) === "", await unsettledKept());
}

async function goneTokenOpensNoReview() {
  await restoreWallet();
  await openTokens();
  await evaluate(`document.querySelector(".token-row").click(); true`);
  await pushReload(`__fx.dropNft()`);
  await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith("Send ")).click(); true`);
  await until(`document.querySelector(".topbar h1")?.textContent === "Send token"`, "the token send screen");
  await ui(`fill("To", ${q(D)})`);
  await sendNext();
  await reviewTransfer();
  await until(`${errorText} !== "" || __ui.has("Confirm token transfer")`, "the next step");
  check(
    "an NFT that has left the wallet opens no review, and says why",
    await evaluate(`${errorText} === "You no longer hold this token" && ${stepMarked} === "Step 2 of 3: How much"`),
    await evaluate(errorText),
  );
}

// 2.0: one pulse of the line when a payment lands. (The phone also vibrates; a browser popup does not.)
/** Set the phone's reduced-motion setting; with none, back to the machine's. */
const setMotion = (value) =>
  page.send("Emulation.setEmulatedMedia", { features: value ? [{ name: "prefers-reduced-motion", value }] : [] });
/** Run a scenario on a phone that allows motion, whatever this machine's own setting. */
const withMotion = (run) => async () => {
  await setMotion("no-preference");
  try {
    await run();
  } finally {
    await setMotion();
  }
};
/** Wait until the wallet has asked for nothing for a second. */
const quiet = () => until(`performance.now() - __fx.lastRequestAt > 1000`, "the wallet to be quiet", 30_000);
/** Run `setup`, let the server push, and wait for the reload that brings, whatever is on screen. */
async function pushReload(setup = "") {
  const count = `__fx.count("blockchain.scripthash.get_history")`;
  await sleep(1_500); // past the watcher's settle window, so the push counts
  const before = await evaluate(count);
  await evaluate(`${setup}; __fx.scanned = false; __fx.serverPush(); true`);
  await until(`${count} > ${before} && __fx.scanned`, "the scan");
  await quiet();
}
/** The page's side of listing payment `i` of those above. */
const lands = (i, height = 0) => `__fx.listTx(${q(INCOMING_TXS[i].txid)}, ${height})`;
/** How many pulses there have been since the page loaded. Android's count of vibrations is not checked: there are none. */
async function expectSignals(label, pulses) {
  const got = await evaluate(`__fx.pulses`);
  check(label, got === pulses, `${got} pulse(s)`);
}

const paymentPulses = withMotion(async () => {
  await restoreWallet(PASSES);
  await quiet();
  await expectSignals("what is there at the start gives no pulse", 0, 0);
  await pushReload();
  await expectSignals("nor does a reload with nothing new", 0, 0);

  await pushReload(lands(0));
  check("a payment lands", (await evaluate(activityRows)) === 2, String(await evaluate(activityRows)));
  await expectSignals("it gives one pulse", 1, 1);
  const drawn = await evaluate(`__fx.pulseStyle`);
  check("the pulse runs once, for under a second", drawn[1] === "1" && drawn[2] > 0 && drawn[2] < 1, q(drawn));
  check("and the line still says what holds", (await evaluate(lineDrawn)) === "verified" && (await evaluate(lineSays)) === VERIFIED);
  await pushReload();
  await expectSignals("the next reload gives none", 1, 1);
  const pending = `document.querySelector("#activity-rows").textContent.includes("Pending")`;
  const waited = await evaluate(pending);
  await pushReload(lands(0, 200));
  check("the payment, pending until now, gets its first block", waited && !(await evaluate(pending)));
  await expectSignals("which gives none", 1, 1);

  await tab("activity");
  await pushReload(lands(1));
  await expectSignals("a payment seen from another screen gives no pulse", 1, 2);
  await backHome();
  await sleep(300);
  await expectSignals("and Home does not pulse for it afterwards", 1, 2);

  await evaluate(`__fx.setVisible(false); true`);
  await pushReload(lands(2));
  await expectSignals("a payment seen while the app is hidden gives neither", 1, 2);
  await evaluate(`__fx.setVisible(true); true`);
  await pushReload();
  check("it is on screen after the return", (await evaluate(rowAmounts)).includes("+0.003"), await evaluate(rowAmounts));
  await expectSignals("and gives neither then", 1, 2);

  await pushReload(lands(3));
  await expectSignals("the next payment seen on Home pulses again", 2, 3);
  check("and nothing is said about it", await evaluate(`${lineSays} === ${q(VERIFIED)} && !document.querySelector(".notice")`));
});

const ownPaymentsDoNotPulse = withMotion(async () => {
  await restoreWallet();
  await openSend();
  await ui(`fill("To", ${q(PAID[0])})`);
  await sendNext();
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Transaction broadcast")`, "the payment to go out");
  const { id } = new radiantjs.Transaction(await evaluate(`__fx.broadcasts[0]`));
  await ui(`click("Done")`);
  await until(`__ui.has("Total balance")`, "the home screen");
  await pushReload(`__fx.listTx(${q(id)}, 0)`);
  const titles = `[...document.querySelectorAll("#activity-rows .row")].map((r) => r.textContent).join(" | ")`;
  check("a payment the wallet sent, with its change, is listed", (await evaluate(activityRows)) === 2, await evaluate(titles));
  await expectSignals("and gives no pulse", 0, 0);
  await pushReload(`__fx.addUnproven()`);
  check("so is a payment to itself", (await evaluate(activityRows)) === 3, await evaluate(titles));
  await expectSignals("which gives neither", 0, 0);
  await pushReload(lands(0));
  await expectSignals("a payment from someone else then gives both", 1, 1);

  // While what it spends cannot be read, the change of a payment sent looks like a payment received.
  const amounts = () => evaluate(rowAmounts);
  await pushReload(`__fx.refuseTx = ${q(MORE_TXS[28].txid)}; __fx.listTx(${q(OLD_SPEND_TX.txid)}, 0)`);
  check("a payment sent, half read, looks like its change received", (await amounts()).includes("+0.18"), await amounts());
  await expectSignals("and gives nothing", 1, 1);
  await pushReload(`__fx.refuseTx = ""`);
  check("read in full it is a payment sent", (await amounts()).includes("−0.11") && !(await amounts()).includes("+0.18"), await amounts());
  await expectSignals("which gives nothing either", 1, 1);
});

const failedReloadsDoNotPulse = withMotion(async () => {
  await restoreWallet();
  await quiet();
  await pushReload(`__fx.dropReload = "list"`);
  await pushReload(`__fx.dropReload = "bodies"`);
  await pushReload(`__fx.dropReload = ""`);
  await expectSignals("reloads that fail, then one that works, give nothing", 0, 0);
  await pushReload(`__fx.dropReload = "list"; ${lands(0)}`);
  await pushReload(`__fx.dropReload = "bodies"`);
  await expectSignals("a payment a failed reload could not read gives nothing yet", 0, 0);
  await pushReload(`__fx.dropReload = ""`);
  await expectSignals("and one of each when it is first read", 1, 1);

  await lockFromSettings();
  await evaluate(`__fx.scanned = false; __fx.dropReload = "list"; true`);
  await unlock();
  await quiet();
  check("the first load after an unlock fails", (await evaluate(activityRows)) === 0);
  await pushReload(`__fx.dropReload = ""`);
  check("and the next one works", (await evaluate(activityRows)) === 2, String(await evaluate(activityRows)));
  await expectSignals("what was there already gives nothing", 1, 1);
});

const newSessionsStartAfresh = withMotion(async () => {
  await restoreWallet();
  await quiet();
  await lockFromSettings();
  await evaluate(`${lands(0)}; true`);
  await unlock();
  await quiet();
  check("a payment came while the wallet was locked", (await evaluate(activityRows)) === 2, String(await evaluate(activityRows)));
  await expectSignals("the unlock gives nothing for it", 0, 0);

  await openSettingsPage("network");
  await evaluate(`${lands(1)}; ${serverRow(OTHER_SERVER)}.querySelector("button").click(); true`);
  await until(inUse(OTHER_SERVER), "the switch of server");
  await backHome();
  await quiet();
  check("a payment is new on the other server", (await evaluate(activityRows)) === 3, String(await evaluate(activityRows)));
  await expectSignals("the switch of server gives nothing for it", 0, 0);

  await openSettingsPage("wallet");
  await evaluate(`__fx.listTx(${q(INCOMING_TXS[5].txid)}, 0, ${q(addressToScriptHash(OTHER_SET_ADDRESS))}); true`);
  await ui(`click("Switch address set…")`);
  await until(`__ui.has("Switch to m/44'/0'?")`, "the switch sheet");
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Switch")`);
  await until(`__ui.has("BIP44 m/44'/0'/0'")`, "the switch to finish");
  await backHome();
  await quiet();
  check("the other address set has a payment of its own", (await evaluate(activityRows)) === 1, String(await evaluate(activityRows)));
  await expectSignals("the switch of address set gives nothing for it", 0, 0);
});

const reducedMotionIsStill = withMotion(async () => {
  await restoreWallet();
  await quiet();
  await setMotion("reduce");
  await pushReload(lands(0));
  check("with reduced motion a payment lands", (await evaluate(activityRows)) === 2, String(await evaluate(activityRows)));
  await expectSignals("with no pulse", 0, 0);
  await setMotion("no-preference");
  await sleep(300);
  await expectSignals("nor later, when the setting is turned off", 0, 0);
  await pushReload(lands(1));
  await expectSignals("the next payment then gives both", 1, 1);
  await until(`!document.querySelector(".beam.pulse")`, "the pulse to end");
  await setMotion("reduce");
  await sleep(300);
  await setMotion("no-preference");
  await sleep(300);
  await expectSignals("turning the setting on and off again does not play it again", 1, 1);
  await sleep(1_500); // past the watcher's settle window, so the push counts
  await evaluate(`${lands(2)}; __fx.serverPush(); true`);
  await until(`!!document.querySelector(".beam.pulse")`, "the next pulse");
  await setMotion("reduce");
  await sleep(100);
  await setMotion("no-preference");
  await sleep(300);
  await expectSignals("nor does doing so while it plays", 2, 2);
  const drawn = `getComputedStyle(document.querySelector(".beam")).animationName`;
  await evaluate(`document.querySelector(".beam").classList.add("pulse"); true`);
  const moving = await evaluate(drawn);
  await setMotion("reduce");
  check("the styles hold the line still too", moving === "beam-pulse" && (await evaluate(drawn)) === "none", `${moving}, ${await evaluate(drawn)}`);
});

async function testnetIsSaid() {
  await restoreWallet();
  const heading = `document.querySelector(".topbar h1").textContent`;
  check("on mainnet the heading is Lumen alone", (await evaluate(heading)) === "Lumen", await evaluate(heading));
  await lockFromSettings();
  // A testnet wallet that an earlier popup left unlocked: the remembered unlock opens it.
  const testnet = { ...JSON.parse(secretsJson(MNEMONIC)), network: "testnet", server: "wss://testnet.invalid" };
  await evaluate(`__session.setItem("rxd.session.unlocked", ${q({ secrets: testnet, expiresAt: Date.now() + 300_000 })}); true`);
  await page.send("Page.reload");
  await until(`!!window.__ui && __ui.has("Total balance")`, "the home screen");
  check("on testnet it says so", (await evaluate(heading)) === "Lumen Testnet", await evaluate(heading));
}

async function failedCheckIsOnHome() {
  await restoreWallet();
  await until(`${lineSays} === "Not verified"`, "the failed check");
  check("the line is off", (await evaluate(lineDrawn)) === "off");
  check(
    "the reason is on Home in full",
    await evaluate(`/Could not verify the chain: .+\\. Nothing here is proven: your balance and history are what the server reports\\./.test(${homeText})`),
  );
  await ui(`click("See details")`);
  check("See details opens the sheet, headed by the same words", (await dialogName()) === "Not verified", String(await dialogName()));
  check("which claims no chain tip", await evaluate(`document.querySelector(".proof-rows").textContent.includes("Chain tipNot verified")`));
  await ui(`click("Close")`);
  await ui(`click("Change server")`);
  check("Change server opens the Network page", (await screenName()) === "Network" && (await evaluate(`!!document.querySelector(".server-row")`)), await screenName());
  await goBack();
  check("Back from there shows the list of Settings", (await screenName()) === "Settings", await screenName());
  await backHome();

  // The chain passes now, and one payment has no proof. Slow enough to see what is drawn meanwhile.
  await evaluate(`__fx.tip = ${CHECKPOINT_HEIGHT}; __fx.addUnproven(); __fx.delay = 150; true`);
  await watchFor(VERIFIED, ...STARTING_OVER);
  await openProof();
  await ui(`click("Refresh")`);
  await until(`!document.querySelector("#busy-title") && __ui.has("The chain itself is verified to block")`, "the new result", 60_000);
  await ui(`click("Close")`);
  check("the old result stays until the new one is whole", !(await evaluate(`window.__seen`)));
  check("a payment that could not be proven leaves the line off", (await evaluate(lineDrawn)) === "off" && (await evaluate(lineSays)) === "Not verified");
  const said = `Not verified0 of 1 confirmed transaction proven (newest 1 checked). The chain itself is verified to block 491,896. Your balance is what the server reports; it is not proven.`;
  check("and Home says how many were, before what it says of the chain", await evaluate(`${homeText}.includes(${q(said)})`), await evaluate(`document.querySelector(".notice.warn")?.textContent`));
}

// The rows and their confirmation counts are on Activity, so the warnings about them are too.
async function activityHasTheWarnings() {
  const notices = `[...document.querySelectorAll(".notice")].map((n) => n.textContent)`;
  /** From Home to Activity, which must show the same notices, one of them with this text. */
  const onActivityToo = async (cause, text) => {
    const home = await evaluate(notices);
    await tab("activity");
    const there = await evaluate(notices);
    check(`${cause}: Activity has Home's notice`, there.some((n) => n.includes(text)) && q(there) === q(home), q(there));
    check(
      "above its rows",
      await evaluate(`(() => {
        const rows = document.querySelector("#activity-rows");
        return [...document.querySelectorAll(".notice")].every((n) => n.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING);
      })()`),
    );
  };

  await restoreWallet();
  await until(`${lineSays} === "Not verified"`, "the failed check");
  await onActivityToo("a failed chain check", "Not verifiedCould not verify the chain: ");
  await ui(`click("See details")`);
  check("its See details opens the sheet", (await dialogName()) === "Not verified", String(await dialogName()));
  await ui(`click("Close")`);
  check("Close closes only that", (await dialogName()) === null && (await screenName()) === "Activity", await screenName());
  await ui(`click("Change server")`);
  check("its Change server opens the Network page", (await screenName()) === "Network", await screenName());
  await backHome();

  await evaluate(`__fx.tip = ${CHECKPOINT_HEIGHT}; __fx.addUnproven(); true`);
  await refreshScan();
  await until(`${homeText}.includes("0 of 1 confirmed transaction proven")`, "the failed proof");
  await onActivityToo("a failed proof", "0 of 1 confirmed transaction proven");

  await restoreWallet(PASSES);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  await tab("activity");
  check("with all well Activity has no notice", (await evaluate(notices)).length === 0, q(await evaluate(notices)));
  await backHome();
  await evaluate(`__fx.addTokenOutput(); true`);
  await refreshScan();
  await onActivityToo("token outputs", "1 of your outputs carry a Glyph token.");
  await backHome();
  await evaluate(`__fx.peerTip = ${CHECKPOINT_HEIGHT + 9}; true`);
  await refreshScan();
  await until(`${lineSays} === "Servers disagree"`, "the other tip");
  await onActivityToo("a server disagreement", "Confirmation counts shown here may be unreliable");
  await backHome();
  await evaluate(`__fx.peerTip = null; true`);
  await refreshScan();
  await until(`${lineSays} === ${q(VERIFIED)}`, "the servers to agree");
  await evaluate(`__fx.dropReload = "list"; __fx.scanned = false; __fx.peersDown = true; true`);
  await refreshScan();
  await onActivityToo("a reload that missed", "Couldn't reload your activity or compare servers.");
  await backHome();
  await evaluate(`__fx.dropReload = ""; __fx.peersDown = false; true`);
  await refreshScan();
  await evaluate(`__fx.failHistory = true; true`);
  await refreshScan();
  await onActivityToo("a failed refresh", "Couldn't refresh: ");
}

async function proofSheetHoldsTheDetails() {
  await restoreWallet(PASSES);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  const sentence = `${VERIFIED} — transactions not proven yet. None of your confirmed payments could be checked in this browser. Your balance is what the server reports; it is not proven.`;
  check("while verified the sentence is not on Home", !(await evaluate(`__ui.has(${q(sentence)})`)));
  const small = `[...document.querySelectorAll(".app button")].filter((b) => b.offsetWidth < 44 || b.offsetHeight < 44).map((b) => b.textContent).join()`;
  check("every button on Home is at least 44 px both ways", (await evaluate(small)) === "", await evaluate(small));
  await openProof();
  check("the sheet is a dialog named by the line's words", (await dialogName()) === VERIFIED, String(await dialogName()));
  check("it holds the sentence in full", await evaluate(`__ui.has(${q(sentence)})`));
  const rows = await evaluate(`[...document.querySelectorAll(".proof-rows > div")].map((r) => [...r.children].map((c) => c.textContent).join(": ")).join("; ")`);
  check(
    "and the network, the server, the tip and the outputs",
    rows === "Network: Radiant mainnet; Connected to: rxdexplorer.com; Chain tip: 491,896; UTXOs: 1 spendable output, 1 address",
    rows,
  );
  check("its buttons are at least 44 px too", (await evaluate(small)) === "", await evaluate(small));
  await evaluate(`__fx.addPending(); true`);
  await ui(`click("Refresh")`);
  await until(`__ui.has("2 spendable outputs, 1 address")`, "the refreshed count");
  check("Refresh scans again, and the sheet stays", (await dialogName()) !== null);
  await until(`!document.querySelector("#busy-title")`, "the refresh to end");
  await ui(`click("Close")`);
  check("Close closes it, and only it", (await dialogName()) === null && (await screenName()) === "Home");
  await openProof();
  await ui(`tapBackdrop()`);
  check("so does a tap beside it", (await dialogName()) === null);
  await sendAndProve(1);
  await tab("home");
  await openProof();
  const proven = `${VERIFIED} — 1 of 1 confirmed transaction proven (newest 1 checked). Your balance is what the server reports; it is not proven.`;
  const shown = await evaluate(`document.querySelector(".proof-sentence").textContent`);
  check("with a payment proven the chain comes first", shown === proven, shown);
  await ui(`click("Close")`);
  // Its block is gone: it waits again, and only the old payment is confirmed.
  await evaluate(`__fx.listTx(${q(CHAIN.sent[0].txid)}, 0); true`);
  await refreshScan();
  const again = await sheetSays();
  check("a proven payment that waits again is not said to be past checking", again.startsWith(`${VERIFIED} — 1 of 1`) && !again.includes("could be checked"), again);
}

async function balanceHides() {
  await restoreWallet(`__store.setItem("rxd.price.usd", JSON.stringify({ usd: 0.5, at: Date.now(), source: "coingecko" })); ${LOCK_AT_ONCE}`);
  await evaluate(`__fx.addPending(); __fx.addPayments(1); true`);
  await refreshScan();
  const card = `document.querySelector(".balance-card").textContent`;
  const HIDDEN = "•••••";
  const shown = await evaluate(card);
  check(
    "Home shows the balance and every line under it",
    ["Total balance", "10RXD", "≈ $5.25", "10.5", "10 confirmed", "0.5 pending", "0.0001 RXD in tokens — not spendable as fees"].every((t) => shown.includes(t)),
    shown,
  );
  const rows = await evaluate(rowAmounts);
  check("and the amounts of its rows", rows === "+0.01,+10", rows);
  const tapBalance = () => evaluate(`document.querySelector(".balance-toggle").click(); true`);
  /** The labels and titles on screen that give an amount away; the ids and dates in them are none. */
  const leaks = () =>
    evaluate(`[...document.querySelectorAll("*")].flatMap((el) => ["aria-label", "title", "alt"].map((name) => el.getAttribute(name) ?? ""))
      .filter((text) => /(^|[^\\d:])(10\\.5|10|0\\.01|0\\.5|5\\.25)( ?RXD|$)/.test(text.replace(/[0-9a-f]{64}/g, ""))).join()`);
  const funds = `[...document.querySelectorAll("button.row-button[title] .value")].map((v) => v.textContent).join()`;
  const walletBalance = `document.querySelector(".settings-page .value.money").textContent`;
  const allHidden = async (where) => {
    const text = await evaluate(card);
    check(`${where} no figure is left in the balance`, !/\d/.test(text), text);
    check(
      "but dots, and how to show it",
      text === `Total balance ${HIDDEN}RXDHidden. Tap to show.${HIDDEN} ${HIDDEN} confirmed${HIDDEN} pending${HIDDEN} RXD in tokens — not spendable as fees`,
      text,
    );
  };
  await tapBalance();
  await allHidden("tapped,");
  check("Home's rows show dots", (await evaluate(rowAmounts)) === `${HIDDEN},${HIDDEN}`, await evaluate(rowAmounts));
  check("and no label or title gives one away", (await leaks()) === "", await leaks());
  await tab("activity");
  check("and so do Activity's", (await evaluate(rowAmounts)) === `${HIDDEN},${HIDDEN}`, await evaluate(rowAmounts));
  check("nor does a label or title there", (await leaks()) === "", await leaks());
  await openTokens();
  check("nothing is hidden in Tokens", !(await evaluate(`__ui.has("${HIDDEN}")`)));
  await backHome();
  await openReceive();
  check("on Receive, Funds by address shows dots", (await evaluate(funds)) === HIDDEN && !(await evaluate(`__ui.has("10.5")`)), await evaluate(funds));
  check("with the address still there to copy, and no amount in its label", (await evaluate(`!!document.querySelector('button[aria-label="Copy address ${ADDRESS}"]')`)) && (await leaks()) === "", await leaks());
  await openSettingsPage("wallet");
  check("the Wallet page shows dots for the balance", (await evaluate(walletBalance)) === `${HIDDEN} RXD` && !(await evaluate(`__ui.has("10.5")`)), await evaluate(walletBalance));
  check("and no label or title there gives it away", (await leaks()) === "", await leaks());
  await backHome();
  await openSend();
  await ui(`fill("To", ${q(DESTINATION)})`);
  await sendNext();
  check("nothing is hidden in Send", await evaluate(`__ui.has("10.5") && !__ui.has("${HIDDEN}")`));
  await ui(`fill("Amount (RXD)", "1")`);
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  check("nor in its review", !(await evaluate(`__ui.has("${HIDDEN}")`)));
  check("hiding it is stored", (await stored("rxd.display.hideBalance")) === "1");
  await restartApp();
  await evaluate(`__fx.addPending(); true`);
  await unlock();
  await until(`__ui.has("in tokens")`, "the tokens line");
  await allHidden("after a restart");
  await tapBalance();
  check("a tap shows it again", (await evaluate(`${card}.includes("10RXD") && !${card}.includes("${HIDDEN}")`)));
  check("and nothing stays stored", (await stored("rxd.display.hideBalance")) === null);
  await openReceive();
  check("then Funds by address shows its amounts", (await evaluate(funds)) === "10.5", await evaluate(funds));
  await openSettingsPage("wallet");
  check("and the Wallet page the balance", (await evaluate(walletBalance)) === "10.5 RXD", await evaluate(walletBalance));

  await restoreWallet("", { mnemonic: OTHER_MNEMONIC });
  const EMPTY = "This wallet is empty.";
  check("an empty wallet is said to be empty", await evaluate(`__ui.has(${q(EMPTY)})`));
  await tapBalance();
  check("but not while the balance is hidden", !(await evaluate(`__ui.has(${q(EMPTY)})`)));
  await tapBalance();
  check("and again once it shows", await evaluate(`__ui.has(${q(EMPTY)})`));
}

async function fundsAreOnReceive() {
  await restoreWallet();
  check("Funds by address is not on Home", !(await evaluate(`__ui.has("Funds by address")`)));
  await openReceive();
  await catchClipboard();
  check("it is on Receive, with its hint", await evaluate(`__ui.has("Funds by address") && __ui.has("Tap an address to copy the full value.")`));
  const row = `document.querySelector('button.row-button[title="${ADDRESS}"]')`;
  const text = await evaluate(`${row}?.textContent ?? ""`);
  check("one row an address, with what it holds", text.includes(ADDRESS.slice(0, 12)) && text.endsWith("10copy"), text);
  await evaluate(`${row}.click(); true`);
  await until(`${row}.textContent.includes("copied")`, "the row to say so");
  check("a tap copies the whole address", (await evaluate(`window.__copied`)) === ADDRESS);
  const label = await evaluate(`${row}.getAttribute("aria-label")`);
  check("which is announced", label === `Address ${ADDRESS} copied`, label);
}

const stored = (key) => evaluate(`__store.getItem(${q(key)})`);

/** What a popup opened again shows when the unlock is still remembered: Home, with no passphrase asked. */
const reopened = `__ui.has("Total balance")`;
/**
 * Stay unlocked: Immediately, chosen before the wallet is set up. A popup opened
 * again then asks for the passphrase, as the Android app does after a restart.
 */
const LOCK_AT_ONCE = `__store.setItem("rxd.session.timeoutMs", "0")`;

/**
 * Close the popup and open it again. With the unlock remembered that shows
 * `reopened`; after a lock, or with LOCK_AT_ONCE, the unlock screen.
 */
async function restartApp(expected = locked) {
  await evaluate(`window.__before = true`);
  await page.send("Page.reload");
  await until(`!window.__before && !!window.__ui && ${expected}`, "the app to start again");
}

const deleteButtons = async (first, second) => {
  await ui(`click(${q(first)})`);
  await evaluate(`window.__deleting = true`);
  await ui(`click(${q(second)})`);
};
async function deleteInSettings() {
  await openSettingsPage("security");
  await deleteButtons("Delete wallet from this browser", "Delete forever");
}
const deleteOnUnlock = () => deleteButtons("Forgot passphrase?", "Delete wallet");
const welcome = `__ui.has("Restore from recovery phrase")`;
/** The app has started again after a deletion; before that the welcome screen may show under the busy sheet. */
const deleted = `!window.__deleting && ${welcome}`;

// ------------------------------------------- the extension's own checks ---

/** Where chrome.storage.session keeps the remembered unlock, and whether it does. */
const SESSION_KEY = "rxd.session.unlocked";
const rememberedNow = `__session.getItem(${q(SESSION_KEY)}) !== null`;
const remembered = () => evaluate(rememberedNow);
/** The unlock is remembered a moment after Home shows: wait for that, or for 3 s. */
const untilRemembered = () => until(rememberedNow, "the unlock to be remembered", 3_000).catch(() => {});
/** The popup closed and opened again, whatever it then shows. */
const reopenPopup = () => restartApp(`(${locked} || ${reopened})`);
const onUnlock = () => evaluate(`${locked} && !${reopened}`);

// The record is in chrome.storage.local before the payment leaves the popup, which may be
// closed the next moment.
async function recordIsStoredBeforeTheBroadcast() {
  const send = BOTH_SENDS[0];
  const frames = `__fx.count("blockchain.transaction.broadcast")`;
  await restoreWallet();
  await send.fill();
  await evaluate(`__record.hold = "set"; true`);
  await confirmNow(send);
  await until(`__record.held === 1`, "the write of the record", 5_000).catch(() => {});
  await sleep(500);
  const waiting = await evaluate(`[__record.held, __record.kept(), ${frames}, __ui.has("Sending…")]`);
  check(
    "while chrome.storage.local.set has not answered, no broadcast frame is sent",
    q(waiting) === q([1, "", 0, true]),
    q(waiting),
  );
  await evaluate(`__record.release(); true`);
  await until(`${frames} === 1`, "the broadcast");
  const [written, kept] = await evaluate(`[__fx.writtenAtBroadcast[0], __fx.keptAtBroadcast[0]]`);
  check("the frame is sent once that write has been answered", written === 1, String(written));
  check("and what is stored under rxd.wallet.unsettled.* is the payment's txid", kept === `${unsettledKey(ADDRESS)}=${await lostTxid()}`, kept);
  await until(sentShown, "it to go out");
  check("it goes out once", (await evaluate(frames)) === 1);
}

async function lockDropsTheRememberedUnlock() {
  await restoreWallet();
  await untilRemembered();
  check("an unlocked wallet is remembered in chrome.storage.session", await remembered());
  await openSettingsPage("security");
  await ui(`click("Lock wallet now")`);
  await until(locked, "the unlock screen");
  await until(`!(${rememberedNow})`, "the remembered unlock to go", 3_000).catch(() => {});
  check("Lock wallet now removes it", !(await remembered()), q(await evaluate(`__session.keys()`)));
  await reopenPopup();
  check("and the popup, opened again, shows Unlock", await onUnlock(), await screenName());
}

async function reloadReopensWithoutAPassphrase() {
  await restoreWallet();
  await untilRemembered();
  await reopenPopup();
  check("a popup opened again inside the stay-unlocked time shows Home", (await screenName()) === "Home" && !(await evaluate(locked)), await screenName());
  check("with no passphrase asked for", await evaluate(`!document.querySelector("input[type=password]")`));
  const asked = await evaluate(`[__fx.count("server.version") > 0, __fx.count("blockchain.scripthash.get_history") > 0]`);
  check("it has connected and scanned again: only the secret was kept", q(asked) === q([true, true]), q(asked));
  check("and the balance is the wallet's", await evaluate(`document.querySelector(".balance-amount").textContent.startsWith("10")`));
  check("the unlock is still remembered", await remembered());
}

async function paymentNeedsThePassphraseAfterAReopen() {
  const confirmOff = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Confirm & send").disabled`;
  await restoreWallet();
  await untilRemembered();
  await restartApp(reopened);
  await BOTH_SENDS[0].fill();
  await reviewPayment();
  await until(`__ui.has("Confirm payment")`, "the review");
  check(
    "after a reopen without a passphrase, the review has the passphrase field, empty",
    (await evaluate(fieldValue("Confirm passphrase"))) === "" && (await evaluate(`document.querySelectorAll("input[type=password]").length`)) === 1,
  );
  check("Confirm & send is off until it is filled", await evaluate(confirmOff));
  await ui(`fill("Confirm passphrase", "not the passphrase")`);
  check("and on once it is", !(await evaluate(confirmOff)));
  await ui(`click("Confirm & send")`);
  await until(`!!${errorText}`, "the refusal");
  check("a wrong passphrase sends nothing", (await evaluate(`__fx.broadcasts.length`)) === 0 && (await evaluate(errorText)).includes("Wrong passphrase"), await evaluate(errorText));
  await ui(`fill("Confirm passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Confirm & send")`);
  await until(`__ui.has("Transaction broadcast")`, "the payment to go out");
  check("the right one sends the payment", (await evaluate(`__fx.broadcasts.length`)) === 1);
}

async function immediatelyRemembersNothing() {
  await restoreWallet();
  await untilRemembered();
  check("with the default time the unlock is remembered", await remembered());
  await openSettingsPage("security");
  await ui(`click("Immediately")`);
  await until(`!(${rememberedNow})`, "the remembered unlock to go", 3_000).catch(() => {});
  check("choosing Immediately removes rxd.session.unlocked at once", !(await remembered()), q(await evaluate(`__session.keys()`)));
  check("the choice is stored, and said", (await stored("rxd.session.timeoutMs")) === "0" && (await evaluate(`__ui.has("Nothing is remembered")`)), String(await stored("rxd.session.timeoutMs")));
  check("the wallet on screen stays open", (await screenName()) === "Security", await screenName());
  await reopenPopup();
  check("the popup, opened again, shows Unlock", await onUnlock(), await screenName());
  await unlock();
  await sleep(500); // time for a write that must not come
  check("and an unlock then remembers nothing either", !(await remembered()), q(await evaluate(`__session.keys()`)));
}

// Android's "Lock (K1)", with what the extension adds: a re-scan that ends after
// the lock must not remember the unlock again either.
async function lockDuringARescanStaysLocked() {
  await restoreWallet();
  await untilRemembered();
  await openSettingsPage("security");
  await sleep(1_200); // past the watcher's settle window, so the push counts
  await evaluate(`__fx.delay = 250; true`);
  const before = await evaluate(`__fx.count("blockchain.scripthash.get_history")`);
  await evaluate(`__fx.serverPush(); true`);
  await until(`__fx.count("blockchain.scripthash.get_history") > ${before}`, "a background re-scan to start");
  await ui(`click("Lock wallet now")`);
  await until(locked, "the unlock screen");
  await until(`performance.now() - __fx.lastRequestAt > 1500`, "the re-scan to end", 30_000);
  check("a lock during a re-scan stays locked", await onUnlock());
  check("with no remembered unlock in chrome.storage.session afterwards", !(await remembered()), q(await evaluate(`__session.keys()`)));
  const open = await evaluate(`__fx.openSockets()`);
  check("and no server connection open", open === 0, `${open} open`);
  await reopenPopup();
  check("the popup, opened again, shows Unlock", await onUnlock(), await screenName());
}

async function backgroundGetsOnlyPublicData() {
  await restoreWallet();
  await until(`__store.getItem("rxd.watch.list") !== null && __fx.messages.some((m) => m.type === "watch:start")`, "the watch list", 5_000).catch(() => {});
  const raw = (await stored("rxd.watch.list")) ?? "";
  const list = raw ? JSON.parse(raw) : {};
  check("after an unlock rxd.watch.list names the server", list.endpoint === "wss://rxdexplorer.com", String(list.endpoint));
  const hashes = list.scripthashes ?? [];
  check(
    "and holds script hashes of 64 hex digits, the wallet's first address among them",
    hashes.length > 0 && hashes.every((hash) => /^[0-9a-f]{64}$/.test(hash)) && hashes.includes(addressToScriptHash(ADDRESS)),
    q(hashes.slice(0, 3)),
  );
  const addresses = list.addresses ?? [];
  check(
    "and addresses of this wallet",
    addresses.length > 0 && addresses.includes(ADDRESS) && addresses.every((address) => ADDRESS_SET_512.includes(addressToScriptHash(address))),
    q(addresses.slice(0, 3)),
  );
  check("with nothing else but when it was saved", Object.keys(list).sort().join() === "addresses,endpoint,savedAt,scripthashes", Object.keys(list).join());
  const messages = await evaluate(`__fx.messages`);
  check(
    "the background is told that the popup opened, and to start watching, and no more than that",
    q(messages.map((m) => Object.keys(m).join()).filter((keys) => keys !== "type")) === "[]" && messages.some((m) => m.type === "watch:start") && messages.some((m) => m.type === "watch:seen"),
    q(messages),
  );
  /** The words of the recovery phrase, and the passphrase, found in `text`. */
  const secrets = (text) => [...new Set(MNEMONIC.split(" ")), PASSPHRASE].filter((word) => new RegExp(`\\b${word}\\b`, "i").test(text));
  check("no word of the recovery phrase is in the list", secrets(raw).length === 0, secrets(raw).join());
  check("nor in any message to the background", secrets(q(messages)).length === 0, secrets(q(messages)).join());
  const local = q(await evaluate(`Object.fromEntries(__store.keys().map((key) => [key, __store.getItem(key)]))`));
  check("nor anywhere in chrome.storage.local, where the vault is encrypted", secrets(local).length === 0, secrets(local).join());
}

async function deletingLeavesNothing() {
  await restoreWallet();
  await untilRemembered();
  await chooseTheme("light"); // a fixed theme has a copy in the page's own localStorage
  const before = await evaluate(`[__store.keys().includes("rxd.wallet.vault.v1"), ${rememberedNow}, localStorage.getItem("rxd.display.theme")]`);
  check("before, the browser holds the vault, the remembered unlock and the theme's copy", q(before) === q([true, true, "light"]), q(before));
  const told = (await evaluate(`__fx.messages`)).length;
  await deleteInSettings();
  await until(deleted, "the welcome screen");
  await sleep(500); // time for a late write that must not come
  const local = await evaluate(`__store.keys().join(", ")`);
  check("after Delete, chrome.storage.local is empty", local === "", local);
  const session = await evaluate(`__session.keys().join(", ")`);
  check("chrome.storage.session is empty", session === "", session);
  const own = await evaluate(`Object.keys(localStorage).join(", ")`);
  check("localStorage has no rxd.display.theme, nor anything else", own === "", own);
  const since = (await evaluate(`__fx.messages`)).slice(told).map((m) => m.type);
  check("the background was told to stop watching", since.includes("watch:stop"), since.join());
  check("and the page shows setup", await evaluate(`${welcome} && __ui.has("Create a new wallet") && !${locked}`));
}

async function wrongPassphrasesWaitAcrossAReload() {
  await restoreWallet();
  await lockFromSettings();
  const said = [];
  for (let i = 0; i < 4; i++) {
    await ui(`fill("Passphrase", "not the passphrase")`);
    await ui(`click("Unlock")`);
    await until(`!!document.querySelector(".error") && ${fieldValue("Passphrase")} === ""`, "the refusal");
    said.push(await evaluate(errorText));
  }
  check("four wrong passphrases are refused", said.length === 4 && said.slice(0, 3).every((text) => text.includes("Wrong passphrase")), q(said));
  await reopenPopup();
  check("the popup, opened again, shows Unlock", await onUnlock(), await screenName());
  await ui(`fill("Passphrase", ${q(PASSPHRASE)})`);
  await ui(`click("Unlock")`);
  await until(`!!document.querySelector(".error") || ${reopened}`, "the answer");
  const answer = await evaluate(errorText);
  check("there the right passphrase is refused: the wait outlives the reload", answer.startsWith("Too many wrong passphrases") && (await onUnlock()), answer);
}

// A remembered unlock is only a secret: without a vault there is no wallet to open with it.
async function rememberedUnlockWithoutAWallet() {
  const kept = { secrets: JSON.parse(secretsJson(MNEMONIC)), expiresAt: Date.now() + 300_000 };
  await page.send("Page.navigate", { url: APP_URL });
  await until(`document.readyState === "complete" && !!window.__ui`, "the app to load");
  await wipe(`__session.setItem(${q(SESSION_KEY)}, ${q(kept)})`);
  check("the browser holds a remembered unlock and no vault", (await evaluate(`[${rememberedNow}, __store.keys().length]`)).join() === "true,0");
  await restartApp(`(${welcome} || ${locked} || ${reopened})`);
  await sleep(500); // time for a connection that must not come
  check("the popup shows setup", await evaluate(`${welcome} && __ui.has("Create a new wallet") && !${locked} && !${reopened}`), await screenName());
  const sockets = await evaluate(`__fx.sockets.length`);
  check("no connection to a server was made", sockets === 0, `${sockets} opened`);
  check("and rxd.session.unlocked is gone", !(await remembered()), q(await evaluate(`__session.keys()`)));
}

// Remembering the unlock is a convenience: a wallet that opened must not depend on it.
async function unlockThatCannotBeRemembered() {
  await restoreWallet(PASSES);
  await until(`${lineSays} === ${q(VERIFIED)}`, "the check to pass");
  await lockFromSettings();
  await evaluate(`__fx.failSessionSet = true; __fx.subscribed = new Set(); true`);
  await unlock();
  await until(`${activityRows} === 1 && __fx.subscribed.size > 0`, "the history and the subscriptions", 10_000).catch(() => {});
  await quiet();
  check("with chrome.storage.session refusing the write, the passphrase still opens Home", (await screenName()) === "Home" && !(await evaluate(locked)), await screenName());
  check("the history rows load", (await evaluate(activityRows)) === 1, String(await evaluate(activityRows)));
  const subscribed = await evaluate(`[__fx.subscribed.size, __fx.subscribed.has(${q(CHAIN.walletHash)})]`);
  check("the server got the address subscriptions", subscribed[0] > 0 && subscribed[1], q(subscribed));
  const errors = await evaluate(`[...document.querySelectorAll(".error, .notice")].map((el) => el.textContent).join(" | ")`);
  check("and no error is on screen", errors === "" && (await evaluate(lineSays)) === VERIFIED, errors);
  check("nothing was remembered", !(await remembered()));
  await reopenPopup();
  check("so the popup, opened again, shows Unlock", await onUnlock(), await screenName());
}

// Reopening a remembered wallet connects and scans again, which can take a while.
async function reopeningSaysWhatItIsDoing() {
  await restoreWallet();
  await untilRemembered();
  const doing = `(document.querySelector(".splash")?.textContent.match(/Connecting to[^…]*…|Scanning[^…]*…/)?.[0] ?? "")`;
  await evaluate(`sessionStorage.setItem("flow.holdAnswers", "true"); window.__before = true`);
  await page.send("Page.reload");
  await until(`!window.__before && !!window.__ui && ${doing} !== ""`, "the splash to say what it is doing", 10_000).catch(() => {});
  const said = await evaluate(doing);
  check("while the server holds its answer back, the splash says what the wallet is doing", said !== "", said || (await evaluate(`document.body.textContent.slice(0, 120)`)));
  check("with neither Unlock nor Home on screen yet", !(await evaluate(`${locked} || ${reopened}`)));
  await evaluate(`__fx.releaseAnswers(); true`);
  await until(`${locked} || ${reopened}`, "the wallet to open");
  check("once the server answers, Home shows, with no passphrase asked", (await screenName()) === "Home" && !(await evaluate(locked)), await screenName());
}

// The effect that reopens a remembered unlock at start must run once: run again when a
// setting changed, it opened the wallet a second time over the one on screen.
async function settingDoesNotReopenTheWallet() {
  await restoreWallet();
  await untilRemembered();
  check("the unlock is remembered", await remembered());
  await quiet();
  await openSettingsPage("display");
  const server = `[__fx.sockets.length, __fx.count("server.version")]`;
  for (const label of ["Hide USD value", "Show USD value"]) {
    const before = await evaluate(server);
    await watchFor("Connecting", "Scanning", "Total balance");
    await ui(`click(${q(label)})`);
    await sleep(1_500);
    check(`"${label}": the page is still Settings, Display`, (await screenName()) === "Display", await screenName());
    check("no busy sheet came up meanwhile", !(await evaluate(`window.__seen || !!document.querySelector("#busy-title")`)));
    const after = await evaluate(server);
    check("and the server saw no new connection and no second handshake", q(after) === q(before), `${q(before)} then ${q(after)}`);
  }
}

// A scrollbar that is drawn takes its width out of the popup's 400 px, and the page then
// scrolls sideways as well.
async function longScreenScrollsDownOnly() {
  await restoreWallet();
  await evaluate(`__fx.addPayments(29); true`);
  await refreshScan();
  await popupSize();
  const measured = `(() => {
    const root = document.documentElement;
    const past = [...document.querySelectorAll("body *")]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden" && box.right > ${POPUP.width};
      })
      .map((el) => el.tagName.toLowerCase() + "." + el.className + " " + el.getBoundingClientRect().right);
    return {
      height: root.scrollHeight,
      widths: [root.scrollWidth, innerWidth, root.clientWidth],
      past: past.slice(0, 5).join(),
      barBottom: document.querySelector("nav.tabbar").getBoundingClientRect().bottom,
    };
  })()`;
  for (const [place, rows] of [["home", 3], ["activity", 25]]) {
    await tab(place);
    await until(`${activityRows} === ${rows}`, `the rows of ${place}`);
    const { height, widths, past, barBottom } = await evaluate(measured);
    check(`${place} is longer than the popup`, height > POPUP.height, String(height));
    check("and exactly 400 wide: its scroll width, the window and what a scrollbar would leave", q(widths) === q([400, 400, 400]), q(widths));
    check("nothing on it reaches past the right edge", past === "", past);
    check("the bar ends at the bottom of the popup", barBottom === POPUP.height, String(barBottom));
  }
  await evaluate(`window.scrollTo(0, 400); true`);
  const scrolled = await evaluate(`scrollY`);
  check("Activity scrolls down", scrolled === 400, String(scrolled));
  for (const place of ["tokens", "activity"]) {
    await tab(place);
    await sleep(100);
    check(`from there, ${place} starts at its top`, (await evaluate(`scrollY`)) === 0, String(await evaluate(`scrollY`)));
  }
}

/**
 * The Android suite's scenarios that apply to the extension, in its order and
 * under its names, then the extension's own. Where Android's name says "a small
 * phone" or a width, the scenario runs at the popup's 400 × 600 here: an
 * extension is never drawn at any other size.
 */
const scenarios = [
  ["Enter twice on Unlock (Minor)", doubleEnterOpensOneSession],
  ["Failed unlock (Minor)", failedUnlockClosesConnection],
  ["Lock while a cross-check connects (Minor)", lockWhileCrossCheckConnects],
  ["Lock while a cross-check waits (Minor)", lockWhileCrossCheckAsks],
  ["Restore with a BIP39 passphrase and account (Minor)", restoreWithBip39PassphraseAndAccount],
  ["Change passphrase (Minor)", changePassphrase],
  ["Send RXD (M2)", leavingWhilePaymentConfirms],
  ["Send a token (M2)", leavingWhileTokenTransferConfirms],
  ["Lock (K1)", lockDuringBackgroundRescan],
  ["Phrase screen (Minor)", phraseLeavesBeforeProtection],
  ["Phrase sheet closed while it unlocks", phraseIsAskedForEveryTime],
  ["A later error (Minor)", lateErrorKeepsTheWallet],
  ["Name lookups switch", nameLookupSwitch],
  ["Show my names switch", showMyNamesSwitch],
  ["Names check: after a scan", namesAreAskedAfterScan],
  ["Names check: a new wallet (Review Focus 4)", newWalletAsksOneAddress],
  ["Names check: the switch off", namesSwitchOffAsksNobody],
  ["Names check: lookups off", lookupsOffAsksNoNames],
  ["Names check: not again within 10 minutes", namesAreNotAskedAgainAtOnce],
  ["Names check: not while hidden (A2)", hiddenAppAsksNoNames],
  ["Names check: a failed one waits a minute", failedNamesCheckWaitsAMinute],
  ["Names check: lock (Review Focus 2)", lockStopsTheNamesCheck],
  ["Names check: one at a time (Review Focus 1)", twoScansOneNamesCheck],
  ["Names check: another wallet (Review Focus 3)", anotherWalletIsAskedAfresh],
  ["Names shown: a count on Home (A1)", homeShowsTheCount],
  ["Names shown: several names", homeCountsTheNames],
  ["Names shown: on Receive", receiveListsTheName],
  ["Names shown: no expiry date (B8)", noExpiryNoDate],
  ["Names shown: expiry and grace", receiveWarnsBeforeExpiry],
  ["Names shown: expiry while Receive is open", expiryOnReceiveIsGrace],
  ["Names shown: registration ended (A1)", endedNameIsNotOffered],
  ["Names shown: held elsewhere", heldElsewhereIsSaid],
  ["Names shown: none", nothingShownWithoutNames],
  ["Names shown: sources disagree", disagreementShowsNothing],
  ["Names shown: a long name at 320 px (Review Focus 5)", longNameFits],
  ["Names shown: kept through a failed check, for an hour (B6)", nameStaysThroughAFailedCheck],
  ["Names shown: gone after a lock", lockingDropsTheName],
  ["Names shown: not another wallet's", anotherWalletShowsNoOldName],
  ["Names shown: gone when switched off", switchingOffRemovesTheName],
  ["Names check: switched off during it (B4)", switchingOffStopsTheNamesCheck],
  ["Names: another operator's server (A2)", otherServerAsksNoNames],
  ["Names: another operator's server, switched on (A2)", otherServerAsksWhenChosen],
  ["Names: switching to another operator's server (A2)", switchingServerRemovesTheName],
  ["Content-Security-Policy (Minor)", contentSecurityPolicy],
  ["Delete wallet (Minor)", deleteWalletLeavesNothing],
  ["Explorer link (Minor)", explorerLinkFailureIsShown],
  ["Coin-type switch (K1)", rescanDoesNotUndoCoinTypeSwitch],
  ["Backup check (K6)", createKeepsPhraseAndChecksBackup],
  ["Offline unlock (K7)", offlineUnlockSaysWhy],
  ["Offline setup (K7)", offlineSetupKeepsWallet],
  ["Chain check and lock (N5)", chainCheckDoesNotOutliveALock],
  ["Chain check failure (N5)", chainFailureIsAnError],
  ["Failed refresh (N3)", failedRefreshKeepsBalance],
  ["Activity date", activityDateIsVisible],
  ["Lost broadcast answer (Minor)", lostReplyIsNotPaidTwice],
  ["Review: destination (Minor)", reviewShowsWholeDestination],
  ["Pay a name: both agree", payAnAgreedName],
  ["Pay a name: conflict", conflictBlocksReview],
  ["Pay a name: one side unregistered", oneSideUnregisteredIsAConflict],
  ["Pay a name: one answer", singleAnswerNeedsATap],
  ["Pay a name: changed before review", repointedNameStopsReview],
  ["Pay a name: single answer changed before review", repointedSingleStopsReview],
  ["Pay a name: To edited during the re-check (C1)", editDuringRecheckStopsReview],
  ["Pay a name: late answer (Review Focus 1)", lateAnswerIsDropped],
  ["Pay a name: late answer for another name (Review Focus 1)", lateAnswerForAnotherName],
  ["Pay a name: lookups off", lookupsOffAsksNobody],
  ["Pay a name: unregistered and unreachable", unknownAndUnreachableNames],
  ["Pay a name: pasted link", pastedLinkFillsAmount],
  ["Pay a name: grace", graceIsSaid],
  ["Send steps: Next", nextNeedsAPayableRecipient],
  ["Send steps: going back", stepsKeepWhatWasTyped],
  ["Send steps: back during the re-check", leavingDuringRecheckOpensNoReview],
  ["Send steps: a review given up", abandonedReviewChangesNothing],
  ["Send steps: the last payment cannot be checked", unknownLastPaymentStopsReview],
  ["Send steps: a failed broadcast", failedBroadcastResendsTheSamePayment],
  ["Send steps: recent recipients", recentRecipientsAreOffered],
  ["Send steps: a small phone", stepsFitASmallPhone],
  ["Token send text (Minor)", tokenSendTextIsClean],
  ["Whole token send (Minor)", wholeTokenSendKeepsTxid],
  ["Send a token to a name", tokenToAnAgreedName],
  ["Token to a name: conflict", tokenConflictBlocksReview],
  ["Token to a name: changed before review", tokenRepointedStopsReview],
  ["Token to a name: link amount is dropped", tokenLinkAmountIsDropped],
  ["Lost token broadcast answer (Minor)", lostTokenReplyIsNotSentTwice],
  ["Token steps: in order", tokenStepsInOrder],
  ["Token steps: a whole token", wholeTokenAsksNoAmount],
  ["Token steps: leaving the review", leavingTokenReviewForgets],
  ["Token steps: a review given up", abandonedTokenReviewChangesNothing],
  ["Token steps: the last transfer", lastTransferIsSettledFirst],
  ["Send and token steps: leaving while the last payment is checked", leavingWhileTheLastPaymentIsChecked],
  ["Send and token steps: an answer nobody waits for", abandonedQuestionChangesNothing],
  ["Send and token steps: a lock or a restart after a lost answer", unknownPaymentOutlivesTheSession],
  ["Send and token steps: a lock or a restart while it is sent", endedWhileTheBroadcastWaits],
  ["Send and token steps: remembered while it is sent", paymentIsRememberedWhileItIsSent],
  ["Send and token steps: a payment that cannot be built", unbuiltPaymentIsNotRemembered],
  ["Send: told while the app is hidden", hiddenNoticeIsNotForgotten],
  ["Send: whose lost payment it is", unknownPaymentIsOneWallets],
  ["Send: deleting the wallet after a lost answer", deletingForgetsTheUnknownPayment],
  ["Send and token steps: the record is written first", broadcastWaitsForTheRecord],
  ["Send and token steps: a record that cannot be written", recordThatCannotBeWritten],
  ["Token steps: the amount edited during the re-check", amountEditedDuringRecheckIsSent],
  ["Token steps: a wrong amount during the re-check", wrongAmountDuringRecheckOpensNoReview],
  ["Token steps: the amount at Confirm", amountIsCheckedAgainAtConfirm],
  ["Token steps: a token that is gone", goneTokenOpensNoReview],
  ["Token steps: a token that is gone with the last transfer", goneTokenStillSettlesTheTransfer],
  ["Token steps: a token that is gone, and a transfer never seen", goneTokenForgetsAnUnseenTransfer],
  ["Token steps: explorer link", tokenExplorerLinkFailureIsShown],
  ["Token steps: a small phone", tokenStepsFitASmallPhone],
  ["To field: edited during the second look-up", editDuringLookupIsNotUnchanged],
  ["Scan: Home without a scanner", homeWithoutScanner],
  ["Home: what the line of light says", lineSaysWhatHolds],
  ["Activity and Home: the history reloads", activityStaysThroughAReload],
  ["Home: history reloads that fail", failedReloadsStillCheck],
  ["Home and Activity: a history that never loaded", historyThatNeverLoaded],
  ["Home: a wallet without a history", walletWithoutHistory],
  ["Home and Activity: the first payment does not load", firstPaymentThatDoesNotLoad],
  ["Home: the first payment waits for its proof", firstPaymentWaitsForItsProof],
  ["Pulse: a payment lands", paymentPulses],
  ["Pulse: the wallet's own payments", ownPaymentsDoNotPulse],
  ["Pulse: reloads that fail", failedReloadsDoNotPulse],
  ["Pulse: a lock, a server, an address set", newSessionsStartAfresh],
  ["Pulse: reduced motion", reducedMotionIsStill],
  ["Home: testnet", testnetIsSaid],
  ["Home: a failed check", failedCheckIsOnHome],
  ["Activity: the same warnings as Home", activityHasTheWarnings],
  ["Home: the sheet behind the line", proofSheetHoldsTheDetails],
  ["Home: hiding the balance", balanceHides],
  ["Receive: funds by address", fundsAreOnReceive],
  ["Settings: a list of pages", settingsIsAListOfPages],
  ["Settings: a server the user added", connectedServerIsMarkedVerified],
  ["Settings: a small phone", settingsFitASmallPhone],
  ["Small buttons: a small phone", smallButtonsAreLargeEnough],
  ["Every control: a small phone", everyControlIsLargeEnough],
  ["Focus: sheets", sheetsTakeAndReturnFocus],
  ["Focus: a text field", fieldFocusShowsOnce],
  ["Theme: the choice and the phone", themeIsChosen],
  ["Theme: a start that fails", failedStartIsReadable],
  ["Theme: deleting the wallet", deletingForgetsTheTheme],
  ["Display: hiding the balance", balanceHidesFromDisplay],
  ["Bar: where it is", barWhereItBelongs],
  ["Bar: a small phone", tabsFitASmallPhone],
  ["Activity tab", activityShowsEveryRow],
  ["Extension: the payment record is stored before the broadcast", recordIsStoredBeforeTheBroadcast],
  ["Extension: a lock drops the remembered unlock", lockDropsTheRememberedUnlock],
  ["Extension: a reload inside the stay-unlocked time reopens the wallet without a passphrase", reloadReopensWithoutAPassphrase],
  ["Extension: a payment still needs the passphrase after such a reopen", paymentNeedsThePassphraseAfterAReopen],
  ["Extension: Stay unlocked: Immediately remembers nothing", immediatelyRemembersNothing],
  ["Extension: a lock during a re-scan stays locked", lockDuringARescanStaysLocked],
  ["Extension: the background gets only public data", backgroundGetsOnlyPublicData],
  ["Extension: deleting the wallet leaves nothing", deletingLeavesNothing],
  ["Extension: wrong passphrases wait across a reload", wrongPassphrasesWaitAcrossAReload],
  ["Extension: a remembered unlock without a wallet opens nothing", rememberedUnlockWithoutAWallet],
  ["Extension: an unlock that cannot be remembered is still a whole wallet", unlockThatCannotBeRemembered],
  ["Extension: reopening a remembered wallet says what it is doing", reopeningSaysWhatItIsDoing],
  ["Extension: changing a setting does not open the wallet again", settingDoesNotReopenTheWallet],
  ["Extension: a long screen scrolls down, never sideways", longScreenScrollsDownOnly],
];

const toRun = scenarios.filter(([name]) => name.toLowerCase().includes(ONLY.toLowerCase()));

try {
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  await popupSize();
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${installFakes})(${q(CHAIN)})`,
  });
  for (const [name, run] of toRun) {
    console.log(`\n${name}`);
    try {
      await run();
    } catch (e) {
      const screen = await evaluate(
        `document.body.innerText.replace(/\\s+/g, " ").slice(0, 240)`,
      ).catch(() => "");
      check("ran to the end", false, `${e.message}. On screen: ${screen}`);
    }
  }
} finally {
  await page.close();
  server.close();
}

if (ONLY) console.log(`\nOnly ${toRun.length} of ${scenarios.length} scenarios were run (--only ${ONLY}).`);
console.log(`\n${failures === 0 ? `FLOW CHECKS PASSED (${checks} checks)` : `${failures} FLOW CHECK(S) FAILED of ${checks}`}`);
process.exit(failures === 0 ? 0 : 1);
