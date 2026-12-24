import { lineState, lineWords } from "../lib/lineState";
import { MAX_TIP_DRIFT } from "../lib/wallet";
import type { Nav } from "../types";
import { Icon } from "./Icon";
import { chainSentence } from "./ProofSheet";

/** Every warning about the balance and the rows, for each screen that shows them. */
export default function Notices({ nav, onDetails }: {
  nav: Nav;
  /** Opens the sheet with the details of the chain check. */
  onDetails: () => void;
}) {
  const { scan } = nav.session;
  const line = lineState({ ...nav, maxTipDrift: MAX_TIP_DRIFT });

  return (
    <>
      {line.kind === "off" && line.cause === "unverified" && (
        <div className="notice warn">
          <Icon name="warning" size={20} />
          <div>
            <strong>{lineWords(line)}</strong>
            <div>{chainSentence(nav)}</div>
            <div className="notice-links">
              <button type="button" onClick={onDetails}>
                See details
              </button>
              <button type="button" onClick={() => nav.openTab("settings", "network")}>
                Change server
              </button>
            </div>
          </div>
        </div>
      )}

      {nav.refreshError && (
        <div className="notice">
          Couldn't refresh: {nav.refreshError}. The balance shown is from the
          last refresh that worked.
        </div>
      )}

      {nav.reloadMissed && (
        <div className="notice">
          Couldn't reload your activity or compare servers. The activity shown
          may be out of date or incomplete.
        </div>
      )}

      {nav.tipDrift !== null && nav.tipDrift > MAX_TIP_DRIFT && (
        <div className="notice">
          <strong>Server disagreement.</strong> This server's chain tip is{" "}
          {nav.tipDrift} blocks away from an independent operator. Confirmation
          counts shown here may be unreliable — switch servers in Settings
          before trusting them.
        </div>
      )}

      {scan.tokenUtxoCount > 0 && (
        <div className="notice">
          {scan.tokenUtxoCount} of your outputs carry a Glyph token. They are
          excluded from spending automatically so the token can never be
          burned as a fee.
        </div>
      )}
    </>
  );
}
