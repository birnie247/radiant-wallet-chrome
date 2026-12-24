import { useState } from "react";
import ActivityList from "../components/ActivityList";
import Notices from "../components/Notices";
import ProofSheet from "../components/ProofSheet";
import type { Nav } from "../types";

/** Every transaction the wallet has loaded: the newest 25 (see loadHistory). */
export default function Activity({ nav }: { nav: Nav }) {
  const [proofOpen, setProofOpen] = useState(false);

  return (
    <div className="app">
      <div className="topbar">
        <h1>Activity</h1>
      </div>
      <div className="content">
        <Notices nav={nav} onDetails={() => setProofOpen(true)} />
        <ActivityList
          entries={nav.history}
          missing={nav.historyMissing}
          totalKnown={nav.historyTotal}
          mode="all"
          hideAmounts={nav.hideBalance}
        />
      </div>

      {proofOpen && <ProofSheet nav={nav} onClose={() => setProofOpen(false)} />}
    </div>
  );
}
