import type { Nav } from "../../types";

/**
 * Settings, Background updates: the switch for the watcher that runs while the
 * popup is closed (see offscreen.ts). It stands where the Android build has its
 * payment notifications.
 */
export default function BackgroundPage({ nav }: { nav: Nav }) {
  return (
    <div className="content">
      <div className="stack">
        <button className="btn" onClick={() => nav.setWatchEnabled(!nav.watchEnabled)}>
          {nav.watchEnabled
            ? "Stop background updates"
            : "Watch for payments in the background"}
        </button>
        <div className="hint">
          {nav.watchEnabled
            ? "The extension keeps a connection to your server while the popup is closed, and lights the toolbar badge when your addresses change. Only your public addresses are watched — never a key."
            : "While off, balances update only while the popup is open. Nothing stays connected in the background."}
        </div>
      </div>
    </div>
  );
}
