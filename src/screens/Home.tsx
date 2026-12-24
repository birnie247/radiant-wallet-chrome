import { useState } from "react";
import { formatRxd, HIDDEN_AMOUNT } from "../lib/money";
import { formatUsdBalance } from "../lib/price";
import { MAX_TIP_DRIFT } from "../lib/wallet";
import { lineState, lineWords } from "../lib/lineState";
import ActivityList from "../components/ActivityList";
import BeamLine from "../components/BeamLine";
import Notices from "../components/Notices";
import ProofSheet from "../components/ProofSheet";
import { Icon } from "../components/Icon";
import { hasEnded } from "../lib/ownNames";
import type { Nav } from "../types";

export default function Home({ nav }: { nav: Nav }) {
  const { scan } = nav.session;
  const [proofOpen, setProofOpen] = useState(false);

  // A count, never a name: anyone can send a name here, and would choose the text.
  const paying = nav.ownNames.filter((n) => n.paysYou && !hasEnded(n)).length;
  const namesLine = paying === 1 ? "1 name pays this wallet" : `${paying} names pay this wallet`;

  const line = lineState({ ...nav, maxTipDrift: MAX_TIP_DRIFT });
  /** Then the words head the first notice instead, which opens the sheet too. */
  const unverified = line.kind === "off" && line.cause === "unverified";

  const hidden = nav.hideBalance;
  const rxd = (photons: bigint, digits: number) => (hidden ? HIDDEN_AMOUNT : formatRxd(photons, digits));
  const wholeBalance = hidden ? HIDDEN_AMOUNT : formatRxd(scan.total, 8).split(".")[0];

  return (
    <div className="app">
      <div className="topbar">
        <h1>
          Lumen
          {nav.session.secrets.network === "testnet" && <span className="testnet"> Testnet</span>}
        </h1>
      </div>

      <div className="content">
        <div className={`balance-card ${line.kind}`}>
          <button type="button" className="balance-toggle" onClick={() => nav.setHideBalance(!hidden)}>
            <span className="balance-label">
              Total balance{" "}
              {hidden ? <Icon name="eye-off" size={16} /> : <Icon name="eye" size={16} label="Tap to hide" />}
            </span>
            <span className={wholeBalance.length > 7 ? "balance-amount long" : "balance-amount"}>
              {wholeBalance}
              <span className="unit">RXD</span>
            </span>
            {hidden ? (
              <span className="balance-fiat">Hidden. Tap to show.</span>
            ) : (
              nav.fiatEnabled &&
              nav.price && (
                <span className="balance-fiat">
                  ≈ {formatUsdBalance(scan.total, nav.price.usd)}
                  {nav.price.stale && (
                    <span className="balance-fiat-note">cached</span>
                  )}
                </span>
              )
            )}
          </button>
          {paying > 0 && (
            <button
              className="name-line"
              aria-label={`${namesLine}. Open Receive.`}
              onClick={() => nav.go("receive")}
            >
              {namesLine}
            </button>
          )}
          <div className="balance-sub">
            {formatRxd(scan.total, 8).includes(".") && (
              <span>{rxd(scan.total, 8)}</span>
            )}
            <span>
              <span className="dot" style={{ color: "var(--success)" }} />{" "}
              {rxd(scan.confirmed, 6)} confirmed
            </span>
            {scan.unconfirmed !== 0n && (
              <span style={{ color: "var(--text-body)" }}>
                {rxd(scan.unconfirmed, 6)} pending
              </span>
            )}
            {nav.lockedPhotons > 0n && (
              <span style={{ color: "var(--text-body)" }}>
                {rxd(nav.lockedPhotons, 4)} RXD in tokens — not spendable
                as fees
              </span>
            )}
          </div>
          <BeamLine state={line} pulse={nav.pulse} />
        </div>

        {!unverified && (
          <button type="button" className={`beam-words ${line.kind}`} onClick={() => setProofOpen(true)}>
            <Icon name={line.kind === "off" ? "warning" : "shield"} size={16} />
            {lineWords(line)}
            <Icon name="next" size={16} />
          </button>
        )}

        <Notices nav={nav} onDetails={() => setProofOpen(true)} />

        <div className="actions">
          <button className="action primary" onClick={() => nav.go("send")}>
            <Icon name="send" size={20} />
            Send
          </button>
          <button className="action" onClick={() => nav.go("receive")}>
            <Icon name="receive" size={20} />
            Receive
          </button>
        </div>

        <div className="section-title plain">Recent</div>
        <ActivityList
          entries={nav.history}
          missing={nav.historyMissing}
          totalKnown={nav.historyTotal}
          mode="latest"
          hideAmounts={hidden}
        />
        <button type="button" className="see-all" onClick={() => nav.openTab("activity")}>
          See all activity
        </button>

        {scan.total === 0n && !hidden && (
          <div className="notice">
            This wallet is empty. Tap <strong>Receive</strong> to get your first
            address — funds sent to it will show up here after the next refresh.
          </div>
        )}
      </div>

      {proofOpen && <ProofSheet nav={nav} onClose={() => setProofOpen(false)} />}
    </div>
  );
}
