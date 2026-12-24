import { shortId } from "../lib/money";
import { recentRecipients } from "../lib/recent";
import type { HistoryEntry } from "../lib/history";
import { Icon } from "./Icon";

/** The addresses last paid, one tap away from To. Nothing when there are none. */
export default function RecentRecipients({
  history,
  onPick,
}: {
  history: HistoryEntry[] | null;
  onPick: (address: string) => void;
}) {
  const recent = recentRecipients(history);
  if (recent.length === 0) return null;
  return (
    <div>
      <div className="section-title plain">Recent</div>
      <div id="recent-recipients">
        {recent.map((address) => (
          <button
            key={address}
            type="button"
            className="row row-button"
            aria-label={`Pay ${address} again`}
            onClick={() => onPick(address)}
          >
            <div className="grow">
              <div className="title">{shortId(address)}</div>
            </div>
            <span className="row-chevron" aria-hidden="true">
              <Icon name="next" size={16} />
            </span>
          </button>
        ))}
      </div>
      <div className="hint">From your recent payments. Nothing extra is stored.</div>
    </div>
  );
}
