import { useState } from "react";
import { changePassphrase, unlockVault } from "../../lib/vault";
import { UNLOCK_TIMEOUT_OPTIONS, describeUnlockTimeout } from "../../lib/session";
import { useBack } from "../../lib/back";
import { useSheetFocus } from "../../lib/useSheetFocus";
import type { Nav } from "../../types";

/** Settings, Security: locking, the passphrase, the recovery phrase and deleting the wallet. */
export default function SecurityPage({ nav }: { nav: Nav }) {
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [revealOpen, setRevealOpen] = useState(false);
  /** The passphrase-change sheet. */
  const [passOpen, setPassOpen] = useState(false);
  const [passCurrent, setPassCurrent] = useState("");
  const [passNext, setPassNext] = useState("");
  const [passRepeat, setPassRepeat] = useState("");
  const [passError, setPassError] = useState("");
  const [passBusy, setPassBusy] = useState(false);
  const [passNote, setPassNote] = useState("");

  function closePassphraseChange() {
    if (passBusy) return;
    setPassOpen(false);
    setPassCurrent("");
    setPassNext("");
    setPassRepeat("");
    setPassError("");
  }

  /** Re-encrypt the vault under a new passphrase; the phrase itself is unchanged. */
  async function submitPassphraseChange() {
    setPassError("");
    if (passNext !== passRepeat) {
      setPassError("The new passphrases do not match.");
      return;
    }
    setPassBusy(true);
    try {
      await changePassphrase(passCurrent, passNext);
      setPassOpen(false);
      setPassCurrent("");
      setPassNext("");
      setPassRepeat("");
      setPassNote("Passphrase changed. Use the new one from now on.");
    } catch (e) {
      setPassError((e as Error).message);
    } finally {
      setPassBusy(false);
    }
  }

  const passSheet = useSheetFocus(passOpen);
  // Back closes an open sheet, unless its work is under way.
  useBack(passOpen, () => {
    closePassphraseChange();
    return true;
  });

  return (
    <>
      <div className="content">
        <div className="stack">
          <button className="btn" onClick={nav.lock}>
            Lock wallet now
          </button>

          <div className="stack" style={{ gap: 8 }}>
            <div style={{ fontWeight: 600, fontSize: "var(--text-md)" }}>Stay unlocked</div>
            <div className="btn-row" style={{ flexWrap: "wrap", gap: 8 }}>
              {UNLOCK_TIMEOUT_OPTIONS.map((option) => (
                <button
                  key={option.ms}
                  className={`btn small ${
                    nav.unlockTimeoutMs === option.ms ? "primary" : ""
                  }`}
                  style={{ flex: "1 1 30%" }}
                  onClick={() => nav.setUnlockTimeoutMs(option.ms)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <div className="hint">
              {nav.unlockTimeoutMs === 0
                ? "Nothing is remembered: every time this popup opens you are asked for your passphrase."
                : `Reopening the popup within ${describeUnlockTimeout(
                    nav.unlockTimeoutMs,
                  )} skips the passphrase. The unlock is held in memory only — never written to disk, cleared when the browser closes — and sending still asks for your passphrase every time.`}
            </div>
          </div>

          <button className="btn" onClick={() => setRevealOpen(true)}>
            Show recovery phrase
          </button>

          <button className="btn" onClick={() => setPassOpen(true)}>
            Change passphrase…
          </button>
          {passNote && <div className="notice">{passNote}</div>}

        </div>

        <div className="section-title">Danger zone</div>
        {confirmWipe ? (
          <div className="danger-zone stack">
            <div style={{ fontSize: "var(--text-sm)" }}>
              This deletes the encrypted wallet from this browser. Without your
              written recovery phrase the funds are gone forever.
            </div>
            <div className="btn-row">
              <button
                className="btn ghost"
                onClick={() => setConfirmWipe(false)}
              >
                Cancel
              </button>
              <button
                className="btn danger"
                onClick={() => void nav.deleteWallet()}
              >
                Delete forever
              </button>
            </div>
          </div>
        ) : (
          <button className="btn danger" onClick={() => setConfirmWipe(true)}>
            Delete wallet from this browser
          </button>
        )}
      </div>

      {passOpen && (
        <div className="sheet-backdrop" onClick={closePassphraseChange}>
          <div
            ref={passSheet}
            className="sheet"
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="passphrase-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div id="passphrase-title" style={{ fontWeight: 700, fontSize: "var(--text-lg)" }}>Change passphrase</div>
            <div className="hint">
              The passphrase encrypts your recovery phrase in this browser. The
              phrase and your addresses stay the same.
            </div>
            <div className="field">
              <label>Current passphrase</label>
              <input
                type="password"
                value={passCurrent}
                onChange={(e) => setPassCurrent(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={passBusy}
              />
            </div>
            <div className="field">
              <label>New passphrase</label>
              <input
                type="password"
                value={passNext}
                onChange={(e) => setPassNext(e.target.value)}
                placeholder="At least 12 characters"
                autoCapitalize="none"
                autoCorrect="off"
                disabled={passBusy}
              />
            </div>
            <div className="field">
              <label>Repeat new passphrase</label>
              <input
                type="password"
                value={passRepeat}
                onChange={(e) => setPassRepeat(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={passBusy}
              />
            </div>
            {passError && <div className="error">{passError}</div>}
            <div className="btn-row">
              <button className="btn ghost" onClick={closePassphraseChange} disabled={passBusy}>
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void submitPassphraseChange()}
                disabled={passBusy || !passCurrent || !passNext}
              >
                {passBusy ? "Changing…" : "Change"}
              </button>
            </div>
          </div>
        </div>
      )}

      {revealOpen && <RevealSheet onClose={() => setRevealOpen(false)} />}

    </>
  );
}

/**
 * Holds the passphrase and the phrase itself: a sheet that was closed takes both
 * with it, also when its unlock ends only afterwards.
 */
function RevealSheet({ onClose }: { onClose: () => void }) {
  const [passphrase, setPassphrase] = useState("");
  const [revealed, setRevealed] = useState("");
  const [revealError, setRevealError] = useState("");
  const [busy, setBusy] = useState(false);
  /** Shown with the phrase when the wallet also needs them to be restored. */
  const [revealExtras, setRevealExtras] = useState("");

  const sheet = useSheetFocus(true);
  useBack(true, () => {
    onClose();
    return true;
  });

  async function reveal() {
    setRevealError("");
    setBusy(true);
    try {
      const secrets = await unlockVault(passphrase);
      setRevealed(secrets.mnemonic);
      setRevealExtras(
        [
          secrets.bip39Passphrase ? `BIP39 passphrase "${secrets.bip39Passphrase}"` : "",
          secrets.account ? `account ${secrets.account}` : "",
        ]
          .filter(Boolean)
          .join(" and "),
      );
      setPassphrase("");
    } catch (e) {
      setRevealError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        ref={sheet}
        className="sheet"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="reveal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div id="reveal-title" style={{ fontWeight: 700, fontSize: "var(--text-lg)" }}>
          {revealed ? "Your recovery phrase" : "Confirm passphrase"}
        </div>

        {revealed ? (
          <>
            <div className="card tight" style={{ background: "var(--bg)" }}>
              <div className="seed-grid">
                {revealed.split(" ").map((w, i) => (
                  <div className="seed-word" key={`${w}-${i}`}>
                    <i>{i + 1}</i>
                    {w}
                  </div>
                ))}
              </div>
            </div>
            {revealExtras && (
              <div className="notice">
                Restoring this wallet also needs its {revealExtras}.
              </div>
            )}
            <div className="notice">
              Anyone with these words can spend your RXD. Never photograph them
              or type them into a website.
            </div>
            <div className="hint">
              This sheet is a browser page: nothing stops a screenshot or a screen
              recorder. Close it as soon as you have written the words down.
            </div>
            <button className="btn" onClick={onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            <div className="field">
              <label>Passphrase</label>
              <input
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={busy}
              />
            </div>
            {revealError && <div className="error">{revealError}</div>}
            <div className="btn-row">
              <button className="btn ghost" onClick={onClose}>
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => void reveal()}
                disabled={busy || passphrase.length === 0}
              >
                {busy ? "Revealing…" : "Reveal"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
