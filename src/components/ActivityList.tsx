import { useState } from "react";
import { formatRxd, HIDDEN_AMOUNT, shortId } from "../lib/money";
import { explorerTxUrl } from "../lib/explorer";
import { openExternalUrl } from "../lib/openTab";
import type { HistoryEntry } from "../lib/history";
import { Icon } from "./Icon";

/**
 * When a transaction happened, in a form that fits beside the id on a phone:
 * relative for the last day, then the date itself ("17 Dec", with the year once
 * it is not the current one). "17d ago" was the old wording; a date answers
 * "when" better once it is no longer fresh.
 */
function timeLabel(seconds?: number): string {
  if (!seconds) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - seconds);
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  const when = new Date(seconds * 1000);
  const sameYear = when.getFullYear() === new Date().getFullYear();
  return when.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

function confirmationBadge(confirmations: number): {
  label: string;
  className: string;
} {
  if (confirmations <= 0) return { label: "Pending", className: "pill warn" };
  if (confirmations < 3) {
    return { label: `${confirmations} conf`, className: "pill warn" };
  }
  return { label: `${confirmations} confs`, className: "pill live" };
}

function ActivityRow({ entry, hideAmount }: { entry: HistoryEntry; hideAmount: boolean }) {
  const badge = confirmationBadge(entry.confirmations);
  const incoming = entry.direction === "received";
  const outgoing = entry.direction === "sent";

  const sent = entry.paidTo ? shortId(entry.paidTo) : "Sent";
  const label = incoming ? "Received" : outgoing ? sent : "Self transfer";
  const sign = incoming ? "+" : outgoing ? "−" : "";
  const amount = entry.net < 0n ? -entry.net : entry.net;

  // Opening the transaction in a block explorer is the whole point of the row
  // being tappable, so it needs the link to be well formed. Null here only
  // happens for a corrupt txid, in which case the row stays inert.
  const exploreUrl = explorerTxUrl(entry.txid);
  const [linkError, setLinkError] = useState("");
  const openExplorer = () => {
    setLinkError("");
    if (exploreUrl) {
      void openExternalUrl(exploreUrl).catch((e) => setLinkError((e as Error).message));
    }
  };

  const body = (
    <>
      <div className={`row-icon ${entry.direction}`}>
        <Icon name={incoming ? "receive" : outgoing ? "send" : "self"} size={20} />
      </div>
      <div className="grow">
        <div className="title">{label}</div>
        {/*
         * The id may give way, the time must not: on a narrow screen the id
         * alone filled this line, and `.sub`'s text-overflow turned " · 17 Dec"
         * into "…", so historical rows showed no date at all.
         */}
        <div className="sub sub-when">
          <span className="sub-id">{shortId(entry.txid, 10, 8)}</span>
          {entry.time ? (
            <span className="sub-time" title={new Date(entry.time * 1000).toLocaleString()}>
              · {timeLabel(entry.time)}
            </span>
          ) : null}
        </div>
      </div>
      <div style={{ textAlign: "right" }}>
        <div className="value money">
          {hideAmount ? HIDDEN_AMOUNT : `${sign}${formatRxd(amount, 6)}`}
        </div>
        <div style={{ marginTop: 4 }}>
          <span className={badge.className}>
            {entry.confirmations === 0 && <span className="dot" />}
            {badge.label}
          </span>
          {/* SPV: the merkle proof tied this transaction to a verified header. */}
          {entry.verified === true && (
            <span
              className="pill"
              style={{ marginLeft: 4 }}
              title="Merkle proof verified against a header chain checked back to this build's checkpoint"
            >
              <Icon name="check" size={12} /> proven
            </span>
          )}
        </div>
      </div>
    </>
  );

  if (!exploreUrl) {
    return <div className="row">{body}</div>;
  }

  return (
    <>
      <button
        type="button"
        className="row row-button"
        onClick={openExplorer}
        aria-label={`View transaction ${entry.txid} in the block explorer`}
      >
        {body}
        <span className="row-chevron" aria-hidden="true">
          <Icon name="external" size={16} />
        </span>
      </button>
      {linkError && <div className="error">{linkError}</div>}
    </>
  );
}

export default function ActivityList({
  entries,
  missing,
  totalKnown,
  mode,
  hideAmounts = false,
}: {
  entries: HistoryEntry[] | null;
  /** No rows only because none could be loaded, see Nav. */
  missing: boolean;
  totalKnown: number;
  /** The newest three rows, or every loaded one: the newest 25, see loadHistory(). */
  mode: "latest" | "all";
  hideAmounts?: boolean;
}) {
  if (entries === null) {
    return (
      <div className="card tight center" style={{ padding: 26 }}>
        <div className="spin" />
        <div className="hint" style={{ marginTop: 12 }}>
          Loading transaction history…
        </div>
      </div>
    );
  }

  if (entries.length === 0) {
    return (
      <div className="card tight">
        <div className="hint">
          {missing
            ? "Couldn't load your activity. The next refresh will try again."
            : "No transactions yet. Confirmation counts appear here once this wallet has on-chain activity."}
        </div>
      </div>
    );
  }

  const visible = mode === "all" ? entries : entries.slice(0, 3);

  return (
    <>
      <div id="activity-rows">
        {visible.map((entry) => (
          <ActivityRow key={`${entry.txid}`} entry={entry} hideAmount={hideAmounts} />
        ))}
      </div>

      {mode === "all" && totalKnown > entries.length && (
        <div className="hint">
          Showing the {entries.length} most recent of {totalKnown}{" "}
          transactions.
        </div>
      )}
    </>
  );
}
