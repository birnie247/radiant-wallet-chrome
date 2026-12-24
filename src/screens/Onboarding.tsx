import { useState } from "react";
import { HDWallet } from "@radiant-core/sdk";
import {
  checkPassphrase,
  LEGACY_COIN_TYPE,
  RADIANT_COIN_TYPE,
  saveVault,
  type WalletSecrets,
} from "../lib/vault";
import { detectSeedDerivation, type CoinTypeGuess } from "../lib/wallet";
import { getPreferredServer } from "../lib/servers";
import { useBack } from "../lib/back";
import BrandMark from "../components/BrandMark";
import { Icon } from "../components/Icon";

type Step = "welcome" | "create" | "check" | "restore" | "passphrase";

function normaliseMnemonic(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, " ");
}

/** `count` different word positions, chosen at random, in order. */
function pickPositions(length: number, count: number): number[] {
  const picked = new Set<number>();
  const random = new Uint32Array(1);
  while (picked.size < count) {
    crypto.getRandomValues(random);
    picked.add(random[0] % length);
  }
  return [...picked].sort((a, b) => a - b);
}

export default function Onboarding({
  onReady,
}: {
  onReady: (secrets: WalletSecrets) => Promise<void>;
}) {
  const [step, setStep] = useState<Step>("welcome");
  const [mnemonic, setMnemonic] = useState("");
  /**
   * The phrase Create generated, kept for the whole setup: a fresh one on every
   * visit made the words written down on a first pass stop matching.
   */
  const [created, setCreated] = useState("");
  /** The word positions the backup check asks for, and what was typed. */
  const [checkPositions, setCheckPositions] = useState<number[]>([]);
  const [checkWords, setCheckWords] = useState<string[]>([]);
  const [restoreInput, setRestoreInput] = useState("");
  /** Restore extras: a BIP39 passphrase ("25th word") and a BIP44 account. */
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [bip39Passphrase, setBip39Passphrase] = useState("");
  const [accountText, setAccountText] = useState("0");
  /**
   * Where the phrase came from. A restore has to ask the chain which address
   * set it belongs to; a new wallet is always the current coin type.
   */
  const [origin, setOrigin] = useState<"create" | "restore">("create");
  const [detected, setDetected] = useState<CoinTypeGuess | null>(null);
  const [busyText, setBusyText] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [repeat, setRepeat] = useState("");
  const [savedSeed, setSavedSeed] = useState(false);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);

  const words = mnemonic ? mnemonic.split(" ") : [];

  function startCreate() {
    setError("");
    setOrigin("create");
    setDetected(null);
    const phrase = created || HDWallet.generateMnemonic();
    setCreated(phrase);
    setMnemonic(phrase);
    setSavedSeed(false);
    setStep("create");
  }

  /** Ask for three words of the phrase back before going on. */
  function startCheck() {
    setError("");
    setCheckPositions(pickPositions(words.length, 3));
    setCheckWords(["", "", ""]);
    setStep("check");
  }

  function checkBackup() {
    const matches = checkPositions.every(
      (position, i) => normaliseMnemonic(checkWords[i] ?? "") === words[position],
    );
    if (!matches) {
      setError(
        "Those words don't match your recovery phrase. Check what you wrote down, or go back to see it again.",
      );
      return;
    }
    setError("");
    leaveSensitive("passphrase");
  }

  function startRestore() {
    setError("");
    setRestoreInput("");
    setAdvancedOpen(false);
    setBip39Passphrase("");
    setAccountText("0");
    setOrigin("restore");
    setDetected(null);
    setStep("restore");
  }

  function leaveSensitive(next: Step) {
    setStep(next);
  }

  // Android's Back does what the arrow on each step does; nothing while one is working.
  useBack(step !== "welcome", () => {
    if (working) return true;
    if (step === "check") setStep("create");
    else if (step === "passphrase") setStep("welcome");
    else leaveSensitive("welcome");
    return true;
  });

  async function acceptRestore() {
    const candidate = normaliseMnemonic(restoreInput);
    const count = candidate ? candidate.split(" ").length : 0;
    if (![12, 15, 18, 21, 24].includes(count)) {
      setError(
        `A recovery phrase has 12, 15, 18, 21 or 24 words (got ${count}).`,
      );
      return;
    }
    try {
      HDWallet.fromMnemonic(candidate, { network: "mainnet" });
    } catch {
      setError(
        "That recovery phrase is not valid — check the words and spelling.",
      );
      return;
    }
    const account = restoreAccount();
    if (account === null) {
      setError("The account is a whole number from 0 to 2147483647.");
      return;
    }
    setError("");
    setMnemonic(candidate);

    // The phrase alone cannot say which BIP44 address set it belongs to: the
    // same words under coin type 512 and 0 are two disjoint sets. Ask the chain
    // now, while the user is still on this step, so a restore does not end in an
    // empty wallet that looks like lost funds.
    setWorking(true);
    setBusyText("Checking which address set this phrase uses…");
    try {
      const guess = await detectSeedDerivation(candidate, {
        network: "mainnet",
        bip39Passphrase,
        account,
        // Probe through the same server the wallet will use, so the answer and
        // the balance that follows come from one source.
        server: getPreferredServer() || undefined,
        onProgress: setBusyText,
      });
      setDetected(guess);
    } finally {
      setWorking(false);
      setBusyText("");
    }

    await leaveSensitive("passphrase");
  }

  /** The account typed on the restore screen, or null when it is not one. */
  function restoreAccount(): number | null {
    const text = accountText.trim();
    if (!/^\d{1,10}$/.test(text)) return null;
    const account = Number(text);
    return account <= 0x7fffffff ? account : null;
  }

  async function finish() {
    setError("");
    // Policy lives in the vault module so creation and unlock can never drift.
    const policyError = checkPassphrase(passphrase);
    if (policyError) {
      setError(policyError);
      return;
    }
    if (passphrase !== repeat) {
      setError("The passphrases do not match.");
      return;
    }
    setWorking(true);
    try {
      const secrets: WalletSecrets = {
        mnemonic,
        network: "mainnet",
        server: "",
        label: "Lumen",
        createdAt: Date.now(),
        // Stored only when the chain told us this is a pre-512 wallet; absent
        // means the current coin type, so nothing is written for new wallets.
        ...(origin === "restore" && detected?.coinType === LEGACY_COIN_TYPE
          ? { coinType: LEGACY_COIN_TYPE }
          : {}),
        // Stored only when used, so a wallet without them is unchanged.
        ...(origin === "restore" && bip39Passphrase ? { bip39Passphrase } : {}),
        ...(origin === "restore" && (restoreAccount() ?? 0) > 0
          ? { account: restoreAccount() ?? 0 }
          : {}),
      };
      await saveVault(passphrase, secrets);
      await onReady(secrets);
    } catch (e) {
      setError((e as Error).message);
      setWorking(false);
    }
  }

  /**
   * What the restore probe found, in plain words.
   *
   * Deliberately three separate outcomes: "found on the old set", "found on the
   * current set", and "couldn't ask / found nothing". The last two must never be
   * merged — claiming a phrase was checked when no server answered would be a
   * lie, and claiming it is empty when it merely could not be read is worse.
   */
  const detectionNote = (() => {
    if (origin !== "restore" || !detected) return "";
    if (detected.inconclusive) {
      return "Couldn't get a full answer from a Radiant server about which address set this phrase uses, so it will use the current one (m/44'/512'). Nothing is lost either way: if the wallet looks empty, Settings → Derivation can switch address sets.";
    }
    if (detected.coinType === LEGACY_COIN_TYPE) {
      return "This phrase has activity on the older address set (m/44'/0'), so Lumen will use that one — it is where your funds are.";
    }
    return detected.hits[RADIANT_COIN_TYPE] > 0
      ? "This phrase has activity on the current address set (m/44'/512')."
      : "No activity found on either address set yet. If you expected funds here, Settings → Derivation can switch address sets.";
  })();

  if (step === "welcome") {
    return (
      <div className="app">
        <div
          className="splash"
          style={{ justifyContent: "flex-start", paddingTop: 40 }}
        >
          <BrandMark />
          <div>
            <div style={{ fontWeight: 700, fontSize: "var(--text-xl)" }}>Lumen RXD Wallet</div>
            <div style={{ color: "var(--text-faint)", fontSize: "var(--text-sm)" }}>
              Non-custodial RXD · keys stay in this browser
            </div>
          </div>
        </div>
        <div
          className="content"
          style={{ justifyContent: "flex-end", gap: 12 }}
        >
          <div className="notice">
            Your recovery phrase is the only way to restore this wallet. Nobody
            — not the developers, not any server — can recover it for you.
          </div>
          <button className="btn primary" onClick={() => void startCreate()}>
            Create a new wallet
          </button>
          <button className="btn" onClick={() => void startRestore()}>
            Restore from recovery phrase
          </button>
          {error && <div className="error">{error}</div>}
        </div>
      </div>
    );
  }

  if (step === "create") {
    return (
      <div className="app">
        <div className="topbar">
          <button
            className="icon-btn"
            aria-label="Back"
            onClick={() => void leaveSensitive("welcome")}
          >
            <Icon name="back" />
          </button>
          <h1>Back up your wallet</h1>
        </div>
        <div className="content">
          <div className="notice">
            Write these 12 words down in order and keep them offline. Anyone who
            has them can spend your RXD.
          </div>
          <div className="card">
            <div className="seed-grid">
              {words.map((w, i) => (
                <div className="seed-word" key={`${w}-${i}`}>
                  <i>{i + 1}</i>
                  {w}
                </div>
              ))}
            </div>
          </div>
          <label className="row" style={{ border: "none", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={savedSeed}
              onChange={(e) => setSavedSeed(e.target.checked)}
              style={{ width: 22, height: 22, flex: "0 0 auto" }}
            />
            <div className="grow" style={{ fontSize: "var(--text-md)" }}>
              I have written down my recovery phrase
            </div>
          </label>
          <button
            className="btn primary"
            disabled={!savedSeed}
            onClick={startCheck}
          >
            Continue
          </button>
        </div>
      </div>
    );
  }

  if (step === "check") {
    return (
      <div className="app">
        <div className="topbar">
          <button className="icon-btn" aria-label="Back" onClick={() => setStep("create")}>
            <Icon name="back" />
          </button>
          <h1>Check your backup</h1>
        </div>
        <div className="content">
          <div className="hint">
            Type these words from the recovery phrase you wrote down, so a
            mistake in your backup shows up now rather than when you need it.
          </div>
          {checkPositions.map((position, i) => (
            <div className="field" key={position}>
              <label>Word {position + 1}</label>
              <input
                className="mono"
                value={checkWords[i] ?? ""}
                onChange={(e) =>
                  setCheckWords((current) =>
                    current.map((word, j) => (j === i ? e.target.value : word)),
                  )
                }
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
          ))}
          {error && <div className="error">{error}</div>}
          <button className="btn primary" onClick={() => void checkBackup()}>
            Continue
          </button>
        </div>
      </div>
    );
  }

  if (step === "restore") {
    return (
      <div className="app">
        <div className="topbar">
          <button
            className="icon-btn"
            aria-label="Back"
            onClick={() => void leaveSensitive("welcome")}
            disabled={working}
          >
            <Icon name="back" />
          </button>
          <h1>Restore wallet</h1>
        </div>
        <div className="content">
          <div className="field">
            <label>Recovery phrase</label>
            <textarea
              className="mono"
              rows={4}
              value={restoreInput}
              onChange={(e) => setRestoreInput(e.target.value)}
              placeholder="word1 word2 word3 …"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          <div className="hint">
            12–24 words separated by spaces. Radiant uses the standard BIP39
            word list. Lumen will check the chain for this phrase and use
            whichever address set it finds — the current m/44&apos;/512&apos; or
            the older m/44&apos;/0&apos; used by earlier Radiant wallets. Only
            derived addresses are sent to the server.
          </div>

          {advancedOpen ? (
            <>
              <div className="field">
                <label>BIP39 passphrase</label>
                <input
                  type="password"
                  value={bip39Passphrase}
                  onChange={(e) => setBip39Passphrase(e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <div className="hint">
                  Only if this phrase was set up with one, sometimes called a
                  25th word. It is not your Lumen passphrase, and a different
                  one opens a different, empty wallet.
                </div>
              </div>
              <div className="field">
                <label>Account</label>
                <input
                  value={accountText}
                  onChange={(e) => setAccountText(e.target.value)}
                  inputMode="numeric"
                  autoCorrect="off"
                />
                <div className="hint">
                  0 unless the wallet that made this phrase used another
                  account: m/44&apos;/coin&apos;/account&apos;.
                </div>
              </div>
            </>
          ) : (
            <button className="btn ghost small" onClick={() => setAdvancedOpen(true)}>
              BIP39 passphrase or account…
            </button>
          )}

          {busyText && <div className="notice">{busyText}</div>}
          {error && <div className="error">{error}</div>}
          <button
            className="btn primary"
            onClick={() => void acceptRestore()}
            disabled={working}
          >
            {working ? "Checking the chain…" : "Continue"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <div className="topbar">
        <button
          className="icon-btn"
          aria-label="Back"
          onClick={() => setStep("welcome")}
          disabled={working}
        >
          <Icon name="back" />
        </button>
        <h1>Protect this wallet</h1>
      </div>
      <div className="content">
        <div className="hint">
          This passphrase encrypts your recovery phrase in this browser. It is
          never sent anywhere. If you forget it, you will need your written
          recovery phrase to get back in.
        </div>
        {detectionNote && <div className="notice">{detectionNote}</div>}
        <div className="field">
          <label>Passphrase</label>
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="At least 12 characters"
            autoCapitalize="none"
            autoCorrect="off"
          />
        </div>
        <div className="field">
          <label>Confirm passphrase</label>
          <input
            type="password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
          />
        </div>
        {error && <div className="error">{error}</div>}
        <button className="btn primary" onClick={finish} disabled={working}>
          {working
            ? "Setting up…"
            : origin === "restore"
              ? "Restore wallet"
              : "Create wallet"}
        </button>
      </div>
    </div>
  );
}
