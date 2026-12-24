import type { Nav } from "../../types";

/** Settings, Names: looking names up, and showing the wallet's own. */
export default function NamesPage({ nav }: { nav: Nav }) {
  return (
    <div className="content">
      <div className="stack">
        <button
          className="btn"
          onClick={() => nav.setNameLookups(!nav.nameLookups)}
        >
          {nav.nameLookups ? "Turn off name lookups" : "Turn on name lookups"}
        </button>
        <div className="hint">
          {!nav.nameLookups
            ? "Names are not looked up. Paste an address instead."
            : nav.showMyNames
              ? "A lookup tells rxdexplorer.com and radiantcore.org which name is being looked up. It happens when you enter a name, and for each name Show my names finds."
              : "A lookup tells rxdexplorer.com and radiantcore.org which name you are about to pay. It happens only when you enter a name."}
        </div>
        <button
          className="btn"
          onClick={() => nav.setShowMyNames(!nav.showMyNames)}
        >
          {nav.showMyNames ? "Hide my names" : "Show my names"}
        </button>
        <div className="hint">
          {nav.showMyNames
            ? "After unlocking, and again as the wallet refreshes, the wallet asks rxdexplorer.com which names your used addresses and your current receive address hold, so that server sees those addresses together. Each name found is then checked with rxdexplorer.com and radiantcore.org, so both see which names your wallet holds."
            : "Nothing is asked and no name is shown. Turning this on sends your used addresses and your current receive address to rxdexplorer.com."}
          {nav.nameLookups ? "" : " Name lookups are off, so this does nothing."}
        </div>
      </div>
    </div>
  );
}
