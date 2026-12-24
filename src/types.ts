import type { ElectrumClient, HDWallet } from "@radiant-core/sdk";
import type { WalletSecrets } from "./lib/vault";
import type { ScanResult } from "./lib/wallet";
import type { HistoryEntry } from "./lib/history";
import type { PriceResult } from "./lib/price";
import type { TokenBalance } from "./lib/glyphs";
import type { OwnName } from "./lib/ownNames";
import type { Tab } from "./lib/navStack";
import type { ThemeChoice } from "./lib/display";

/** An unlocked, connected wallet. Lives only in memory. */
export interface Session {
  secrets: WalletSecrets;
  wallet: HDWallet;
  client: ElectrumClient;
  endpoint: string;
  scan: ScanResult;
  /** Glyph token balances, grouped by ref. Empty when the wallet owns none. */
  tokens: TokenBalance[];
  /** True while the background token scan is running. */
  tokensScanning: boolean;
  /** True when the last token scan failed (stale list shown as-is). */
  tokensError: boolean;
  /** Sum of RXD photons locked up inside token UTXOs across all tokens. */
  lockedPhotons: bigint;
}

export type Screen =
  | "home"
  | "receive"
  | "send"
  | "settings"
  | "activity"
  | "tokens"
  | "tokenDetail"
  | "tokenSend";

/** The pages of Settings. */
export type SettingsPage =
  | "wallet"
  | "network"
  | "security"
  | "display"
  | "background"
  | "names"
  | "about";

/** Navigation + wallet handles handed to every screen. */
export interface Nav {
  session: Session;
  /** Open a screen on top of this one. */
  go: (screen: Screen) => void;
  /** One screen back; from Home, nowhere. */
  back: () => void;
  /** Go to a place in the bottom bar; to Settings, also to one of its pages. */
  openTab: (tab: Tab, page?: SettingsPage) => void;
  /** Open Send with the To field filled from this text (a scanned code). */
  sendTo: (text: string) => void;
  refresh: () => Promise<void>;
  lock: () => void;
  /** Drop the current socket and connect again (used after a server change). */
  reconnect: () => Promise<void>;
  /** Non-empty while a long operation is running. */
  busy: string;
  /** Why the last refresh failed; the balance shown is from the last good one. */
  refreshError: string;
  /** Confirmation-annotated history, newest first. Null until loaded. */
  history: HistoryEntry[] | null;
  /** Counts the payments that landed while the wallet was on screen; the line pulses when it changes. */
  pulse: number;
  /** Total transactions known across all addresses (may exceed history.length). */
  historyTotal: number;
  /** There are no rows because the last history load was not whole, not because the wallet has none. */
  historyMissing: boolean;
  /**
   * Difference between the primary server's tip and an independent operator's.
   * Null when no cross-check was possible. Non-zero means the servers disagree.
   */
  tipDrift: number | null;
  /** The last reload could neither read the history nor compare the servers. */
  reloadMissed: boolean;
  /**
   * Result of SPV header verification, or null before the first attempt.
   * `ok: false` means the chain could not be verified and `reason` says why — the
   * wallet stays usable, but nothing should claim to be proven.
   */
  spv: {
    ok: boolean;
    tip: number;
    checked: number;
    reason: string;
  } | null;
  /**
   * How many of the displayed transactions SPV actually checked, and how many
   * proved. `checked` can be smaller than the number of confirmed rows (the work is
   * bounded), and `proven < checked` means at least one proof failed — which is a
   * warning, not a rounding artefact.
   */
  spvProofs: { checked: number; proven: number } | null;
  /**
   * Re-derive this wallet under another SLIP-44 coin type and re-scan.
   *
   * Changing the coin type re-encrypts the vault, so the passphrase is required;
   * a wrong one throws before anything on screen changes.
   */
  switchDerivation: (coinType: number, passphrase: string) => Promise<void>;
  /** Glyph token balances, grouped by ref (identity — never name/ticker). */
  tokens: TokenBalance[];
  tokensScanning: boolean;
  tokensError: boolean;
  /** RXD photons locked inside token UTXOs; excluded from spending. */
  lockedPhotons: bigint;
  /** Open a token's detail screen. */
  openToken: (token: TokenBalance) => void;
  /** Open the send-token flow for this token. */
  openTokenSend: (token: TokenBalance) => void;
  /**
   * How long the unlocked session survives a popup close, in milliseconds.
   * 0 means "lock immediately": nothing is kept, so every popup open asks for
   * the passphrase.
   */
  unlockTimeoutMs: number;
  setUnlockTimeoutMs: (ms: number) => void;
  /**
   * Whether the extension keeps watching the chain while the popup is closed.
   * Only public data crosses into the background, so this is a privacy choice
   * rather than a security one.
   */
  watchEnabled: boolean;
  setWatchEnabled: (enabled: boolean) => void;
  /** RXD/USD price, or null when unavailable or fiat display is off. */
  price: PriceResult | null;
  /** Whether fiat values are shown (opt-out; see price.ts). */
  fiatEnabled: boolean;
  setFiatEnabled: (enabled: boolean) => void;
  /** The theme chosen in Settings (see display.ts). */
  theme: ThemeChoice;
  setTheme: (choice: ThemeChoice) => void;
  /** Whether the balance and the amounts of past payments show as dots (see display.ts). */
  hideBalance: boolean;
  setHideBalance: (hidden: boolean) => void;
  /** Whether a .rxd name may be looked up (opt-out; see waveNames.ts). */
  nameLookups: boolean;
  setNameLookups: (enabled: boolean) => void;
  /** Whether the wallet's own .rxd names are shown (the user's choice, or the server's default; see App.tsx). */
  showMyNames: boolean;
  setShowMyNames: (enabled: boolean) => void;
  /** The names this wallet holds, confirmed; empty when there is none to show. */
  ownNames: OwnName[];
  /** Delete the wallet and everything the app stored, then start again. */
  deleteWallet: () => Promise<void>;
}
