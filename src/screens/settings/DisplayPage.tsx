import { formatUsdPrice } from "../../lib/price";
import type { ThemeChoice } from "../../lib/display";
import type { Nav } from "../../types";

const THEMES: { choice: ThemeChoice; label: string }[] = [
  { choice: "system", label: "System" },
  { choice: "dark", label: "Dark" },
  { choice: "light", label: "Light" },
];

/** Settings, Display: the USD value, the theme and hiding the balance. */
export default function DisplayPage({ nav }: { nav: Nav }) {
  return (
    <div className="content">
      <div className="stack">
        <button
          className="btn"
          onClick={() => nav.setFiatEnabled(!nav.fiatEnabled)}
        >
          {nav.fiatEnabled ? "Hide USD value" : "Show USD value"}
        </button>
        <div className="hint">
          {nav.fiatEnabled
            ? `Price from ${nav.price?.source ?? "a public price API"}${
                nav.price ? `: ${formatUsdPrice(nav.price.usd)} per RXD` : " — unavailable right now"
              }${nav.price?.stale ? " (cached)" : ""}. Requests go to the price provider, which sees your IP address.`
            : "Fiat values are hidden and no price requests are made."}
        </div>
        <div className="section-title plain" id="theme-title">
          Theme
        </div>
        <div className="segments" role="radiogroup" aria-labelledby="theme-title">
          {THEMES.map(({ choice, label }) => (
            <label key={choice}>
              <input
                type="radio"
                name="theme"
                value={choice}
                checked={nav.theme === choice}
                onChange={() => nav.setTheme(choice)}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
        <div className="hint">System follows the setting on your computer.</div>
        <button
          className="btn"
          onClick={() => nav.setHideBalance(!nav.hideBalance)}
        >
          {nav.hideBalance ? "Show balance" : "Hide balance"}
        </button>
        <div className="hint">
          The balance and amounts show as dots until you tap the balance on
          Home. Remembered in this browser only.
        </div>
      </div>
    </div>
  );
}
