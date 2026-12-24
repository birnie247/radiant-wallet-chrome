import { useState } from "react";
import { LEGACY_COIN_TYPE, RADIANT_COIN_TYPE } from "../../lib/vault";
import { formatRxd, HIDDEN_AMOUNT, shortId } from "../../lib/money";
import { useBack } from "../../lib/back";
import { useSheetFocus } from "../../lib/useSheetFocus";
import type { Nav } from "../../types";

/** Settings, Wallet: what is open, and which address set it uses. */
export default function WalletPage({ nav }: { nav: Nav }) {
  const { session } = nav;
  const network = session.secrets.network;
  /** Coin type this wallet derives with; LEGACY_COIN_TYPE marks a pre-512 seed. */
  const coinType = session.secrets.coinType ?? RADIANT_COIN_TYPE;
  /** The other address set — the only other choice there is. */
  const nextCoinType =
    coinType === LEGACY_COIN_TYPE ? RADIANT_COIN_TYPE : LEGACY_COIN_TYPE;

  /** The coin type a pending derivation switch would move to. */
  const [derivationOpen, setDerivationOpen] = useState(false);
  const [derivePassphrase, setDerivePassphrase] = useState("");
  const [deriveError, setDeriveError] = useState("");
  const [deriveBusy, setDeriveBusy] = useState(false);

  /**
   * Move the wallet to the other BIP44 coin type. The passphrase is required
   * because the vault is re-encrypted with the new value; a wrong one fails
   * before anything changes, and the sheet stays open with the error.
   */
  async function switchAddressSet() {
    setDeriveError("");
    setDeriveBusy(true);
    try {
      await nav.switchDerivation(nextCoinType, derivePassphrase);
      setDerivationOpen(false);
      setDerivePassphrase("");
    } catch (e) {
      setDeriveError((e as Error).message);
    } finally {
      setDeriveBusy(false);
    }
  }

  return (
    <>
      <div className="content">
        <div className="card tight">
          <div className="row" style={{ paddingTop: 0 }}>
            <div className="grow">
              <div className="title">Network</div>
              <div className="sub">
                {network === "mainnet" ? "Radiant mainnet" : "Radiant testnet"}
              </div>
            </div>
            <span className="pill live">
              <span className="dot" /> {network}
            </span>
          </div>
          <div className="row">
            <div className="grow">
              <div className="title">Balance</div>
              <div className="sub">
                {session.scan.utxos.length} UTXO
                {session.scan.utxos.length === 1 ? "" : "s"}
              </div>
            </div>
            <div className="value money">
              {nav.hideBalance ? HIDDEN_AMOUNT : formatRxd(session.scan.total, 8)} RXD
            </div>
          </div>
          <div className="row">
            <div className="grow">
              <div className="title">Next address</div>
              <div className="sub">
                {shortId(session.scan.nextReceive.address, 12, 10)}
              </div>
            </div>
            <div className="sub">{session.scan.nextReceive.path}</div>
          </div>
          <div className="row">
            <div className="grow">
              <div className="title">Connected to</div>
              <div className="sub">{session.endpoint.replace("wss://", "")}</div>
            </div>
          </div>
        </div>

        <div className="section-title">Derivation</div>
        <div className="card tight">
          <div className="row" style={{ paddingTop: 0 }}>
            <div className="grow">
              <div className="title">Address set</div>
              <div className="sub">
                BIP44 m/44&apos;/{coinType}&apos;/{session.secrets.account ?? 0}&apos;/change/index
              </div>
            </div>
            {coinType === LEGACY_COIN_TYPE && (
              <span className="pill warn">legacy</span>
            )}
            {session.secrets.bip39Passphrase && (
              <span className="pill">BIP39 passphrase</span>
            )}
          </div>
        </div>
        <div className="btn-row" style={{ flexWrap: "wrap" }}>
          <button
            className="btn small"
            disabled={!!nav.busy}
            onClick={() => {
              setDeriveError("");
              setDerivePassphrase("");
              setDerivationOpen(true);
            }}
          >
            Switch address set…
          </button>
        </div>
        <div className="hint">
          One recovery phrase derives a completely different set of addresses
          under each coin type, and funds only appear under the one that holds
          them.
          {coinType === LEGACY_COIN_TYPE
            ? " This wallet is on the older set — switch back to m/44'/512' if it was created in Lumen."
            : " Switch to m/44'/0' if this wallet came from an older Radiant app and looks empty."}
        </div>
      </div>

      {derivationOpen && (
        <DerivationSheet
          nextCoinType={nextCoinType}
          passphrase={derivePassphrase}
          setPassphrase={setDerivePassphrase}
          error={deriveError}
          busy={deriveBusy}
          onSwitch={() => void switchAddressSet()}
          onClose={() => {
            if (deriveBusy) return;
            setDerivationOpen(false);
            setDerivePassphrase("");
            setDeriveError("");
          }}
        />
      )}
    </>
  );
}

/**
 * Switch the wallet to the other BIP44 coin type.
 *
 * This is a re-derivation, not a transfer: nothing is signed, broadcast or
 * moved, and funds on the other address set stay exactly where they are — they
 * merely stop being visible here until the user switches back. Saying that out
 * loud is the difference between a fix and a panic.
 */
function DerivationSheet({
  nextCoinType,
  passphrase,
  setPassphrase,
  error,
  busy,
  onSwitch,
  onClose,
}: {
  nextCoinType: number;
  passphrase: string;
  setPassphrase: (v: string) => void;
  error: string;
  busy: boolean;
  onSwitch: () => void;
  onClose: () => void;
}) {
  const sheet = useSheetFocus(true);
  useBack(true, () => {
    if (!busy) onClose();
    return true;
  });
  return (
    <div className="sheet-backdrop" onClick={busy ? undefined : onClose}>
      <div
        ref={sheet}
        className="sheet"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="derivation-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div id="derivation-title" style={{ fontWeight: 700, fontSize: "var(--text-lg)" }}>
          Switch to m/44&apos;/{nextCoinType}&apos;?
        </div>
        <div className="hint">
          {nextCoinType === LEGACY_COIN_TYPE
            ? "Older Radiant wallets derived at m/44'/0'. Use this if the wallet was restored from one of them and the balance looks empty."
            : "m/44'/512' is the current Radiant default, used by wallets created in Lumen."}
        </div>
        <div className="hint">
          The same recovery phrase derives a different set of addresses under
          each coin type. Switching sends, moves and signs nothing — funds on the
          other address set stay exactly where they are, but they will not be
          shown until you switch back.
        </div>
        <div className="field">
          <label>Passphrase</label>
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
          />
        </div>
        {error && <div className="error">{error}</div>}
        <div className="btn-row">
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={onSwitch}
            disabled={busy || passphrase.length === 0}
          >
            {busy ? "Switching…" : "Switch"}
          </button>
        </div>
      </div>
    </div>
  );
}
