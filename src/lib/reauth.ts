/**
 * Step-up authentication for actions that move money.
 *
 * An unlocked session is remembered across popup opens (see session.ts), so
 * being unlocked must not, on its own, authorise a payment. Every spend goes
 * through the passphrase first, re-derived against the encrypted vault. The
 * Android build also accepts a biometric here; a browser has no key store that
 * a biometric unlocks, so this build has the passphrase only.
 *
 * The extra check: the secret that comes back must belong to the wallet
 * currently open. A vault can be replaced under a remembered unlock, and
 * signing with the wrong seed would broadcast a transaction from an account the
 * user did not mean to spend. Better to refuse and ask again than to send the
 * wrong funds.
 */
import { unlockVault, type WalletSecrets } from "./vault";

/** Collapse spacing/case so a phrase re-typed or re-wrapped still matches. */
function normaliseMnemonic(mnemonic: string | undefined): string {
  return (mnemonic ?? "").trim().toLowerCase().split(/\s+/).join(" ");
}

/** Throw unless the confirmed secret is the wallet that is currently open. */
function assertSameWallet(
  confirmed: WalletSecrets,
  session: WalletSecrets,
): void {
  // The same words with another BIP39 passphrase or account are another wallet.
  if (
    normaliseMnemonic(confirmed.mnemonic) !== normaliseMnemonic(session.mnemonic) ||
    (confirmed.bip39Passphrase ?? "") !== (session.bip39Passphrase ?? "") ||
    (confirmed.account ?? 0) !== (session.account ?? 0)
  ) {
    throw new Error(
      "That unlocks a different wallet — lock and unlock before sending",
    );
  }
}

/** Re-derive the vault with the passphrase and check it is this wallet. */
export async function confirmWithPassphrase(
  passphrase: string,
  session: WalletSecrets,
): Promise<void> {
  if (!passphrase) {
    throw new Error("Enter your passphrase to authorise this payment");
  }
  const confirmed = await unlockVault(passphrase);
  assertSameWallet(confirmed, session);
}
