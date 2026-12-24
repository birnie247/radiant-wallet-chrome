import { useState, type ReactNode } from "react";
import { useBack } from "../lib/back";

type ReviewControl = ReturnType<typeof useReviewStep>;

/** The review step's proof of the owner, shared by both Send screens. */
export function useReviewStep(
  working: boolean,
  onCancel: () => void,
  onConfirm: (passphrase: string) => void,
) {
  // Send-time re-authentication (security report LOW/MED-3). Gone when this step
  // is left: the next review asks for it again.
  const [passphrase, setPassphrase] = useState("");
  // Back is Cancel, but not while confirming: the payment would still go out.
  useBack(true, () => {
    if (!working) onCancel();
    return true;
  });

  return { working, onCancel, passphrase, setPassphrase, submit: onConfirm };
}

/** `children` is the hint under the field, if the screen has one. */
export function PassphraseField({ control, placeholder, children }: {
  control: ReviewControl;
  placeholder: string;
  children?: ReactNode;
}) {
  return (
    <div className="field">
      <label>Confirm passphrase</label>
      <input
        type="password"
        value={control.passphrase}
        onChange={(e) => control.setPassphrase(e.target.value)}
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect="off"
        disabled={control.working}
      />
      {children}
    </div>
  );
}

export function ReviewButtons({ control }: { control: ReviewControl }) {
  const { working, onCancel, passphrase, submit } = control;
  return (
    <div className="btn-row">
      <button className="btn ghost" onClick={onCancel} disabled={working}>
        Cancel
      </button>
      <button
        className="btn primary"
        onClick={() => submit(passphrase)}
        disabled={working || passphrase.length === 0}
      >
        {working ? "Sending…" : "Confirm & send"}
      </button>
    </div>
  );
}
