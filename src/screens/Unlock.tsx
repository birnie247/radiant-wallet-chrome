import { useRef, useState } from "react";
import BrandMark from "../components/BrandMark";

/**
 * Passphrase unlock. The Android build also offers a biometric here; a browser
 * has no key store that a biometric unlocks, so the passphrase is the only door.
 */
export default function Unlock({
  notice,
  onUnlock,
  onDelete,
}: {
  /** Why setup could not open the wallet it saved, if that is how we got here. */
  notice?: string;
  onUnlock: (passphrase: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [confirmWipe, setConfirmWipe] = useState(false);
  /**
   * An unlock is running. A ref, not `working`: two Enter presses arrive before
   * a re-render, and each opened a session whose connection outlived the lock.
   */
  const unlocking = useRef(false);

  async function submit() {
    if (unlocking.current) return;
    unlocking.current = true;
    setError("");
    setWorking(true);
    try {
      await onUnlock(passphrase);
    } catch (e) {
      setError((e as Error).message);
      setPassphrase("");
      setWorking(false);
    } finally {
      unlocking.current = false;
    }
  }

  return (
    <div className="app">
      <div
        className="splash"
        style={{ justifyContent: "flex-start", paddingTop: 48 }}
      >
        <BrandMark />
        <div>
          <div style={{ fontWeight: 700, fontSize: "var(--text-xl)" }}>Welcome back</div>
          <div style={{ color: "var(--text-faint)", fontSize: "var(--text-sm)" }}>
            Enter your passphrase to unlock
          </div>
        </div>
      </div>

      <div className="content" style={{ justifyContent: "flex-end", gap: 14 }}>
        {notice && <div className="notice">{notice}</div>}
        <div className="field">
          <label>Passphrase</label>
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="Your wallet passphrase"
            autoCapitalize="none"
            autoCorrect="off"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === "Enter" && passphrase.length > 0) void submit();
            }}
          />
        </div>
        {error && <div className="error">{error}</div>}
        <button
          className="btn primary"
          disabled={working || passphrase.length === 0}
          onClick={submit}
        >
          {working ? "Unlocking…" : "Unlock"}
        </button>

        <hr className="hr" />

        {confirmWipe ? (
          <div className="danger-zone stack">
            <div style={{ fontSize: "var(--text-sm)" }}>
              This permanently deletes the wallet from this browser. You can only
              get your funds back with your written recovery phrase.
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
                onClick={() => void onDelete()}
              >
                Delete wallet
              </button>
            </div>
          </div>
        ) : (
          <button
            className="btn ghost small"
            onClick={() => setConfirmWipe(true)}
          >
            Forgot passphrase?
          </button>
        )}
      </div>
    </div>
  );
}
