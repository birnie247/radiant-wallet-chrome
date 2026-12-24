import { useBack } from "../lib/back";
import { lineState, lineWords } from "../lib/lineState";
import { describeProofs, proofCandidates } from "../lib/spv";
import { useSheetFocus } from "../lib/useSheetFocus";
import { MAX_TIP_DRIFT } from "../lib/wallet";
import type { Nav } from "../types";
import { Icon } from "./Icon";

/** What the chain check found, in full; null before there is anything to say. */
export function chainSentence(nav: Nav): string | null {
  if (!nav.spv) {
    return nav.historyMissing ? "Your history could not be loaded, so no payment was checked." : null;
  }
  if (!nav.spv.ok) {
    return `Could not verify the chain: ${nav.spv.reason}. Nothing here is proven: your balance and history are what the server reports.`;
  }
  // The wording of the proofs lives in spv.ts so it can be tested: it must not
  // confuse "nothing confirmed yet" with "not checked" or with a failed proof.
  const confirmedCount = (nav.history ?? []).filter((e) => e.height > 0).length;
  const proofs = describeProofs(nav.spvProofs, confirmedCount);
  const block = nav.spv.tip.toLocaleString("en-US");
  const balance = "Your balance is what the server reports; it is not proven.";
  // Under "Not verified": what failed comes first, not what passed.
  if (nav.spvProofs && nav.spvProofs.proven < nav.spvProofs.checked) {
    return `${proofs}. The chain itself is verified to block ${block}. ${balance}`;
  }
  // "Not proven yet" alone would sound as if a check were still to come. It is for
  // a payment that confirmed since the last one, but not for those too old to check.
  const unchecked =
    nav.spvProofs?.checked === 0 && confirmedCount > 0 && proofCandidates(nav.history ?? []).length === 0
      ? " None of your confirmed payments could be checked in this browser."
      : "";
  const checked = nav.historyMissing ? "your history could not be loaded, so no payment was checked" : proofs;
  return `Chain verified to block ${block} — ${checked}.${unchecked} ${balance}`;
}

/** What stands behind the words of the line of light. */
export default function ProofSheet({ nav, onClose }: { nav: Nav; onClose: () => void }) {
  const { scan, secrets, endpoint } = nav.session;
  const state = lineState({ ...nav, maxTipDrift: MAX_TIP_DRIFT });
  const sentence = chainSentence(nav);
  // Every used address: the count is a fact about the wallet.
  const usedCount = scan.addresses.filter((a) => a.used).length;

  const sheet = useSheetFocus(true);
  useBack(true, () => {
    onClose();
    return true;
  });

  const rows = [
    ["Network", secrets.network === "mainnet" ? "Radiant mainnet" : "Radiant testnet"],
    ["Connected to", endpoint.replace("wss://", "")],
    // Only a tip that was checked.
    ["Chain tip", nav.spv?.ok ? nav.spv.tip.toLocaleString("en-US") : nav.spv ? "Not verified" : "Not checked yet"],
    [
      "UTXOs",
      `${scan.utxos.length} spendable output${scan.utxos.length === 1 ? "" : "s"}, ${usedCount} address${
        usedCount === 1 ? "" : "es"
      }`,
    ],
  ];

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        ref={sheet}
        className="sheet"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="proof-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={`proof-title ${state.kind}`}>
          <Icon name={state.kind === "off" ? "warning" : "shield"} />
          <span id="proof-title">{lineWords(state)}</span>
        </div>
        {sentence && <div className="proof-sentence">{sentence}</div>}
        <dl className="proof-rows">
          {rows.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <div className="btn-row">
          <button className="btn primary" onClick={() => void nav.refresh()} disabled={!!nav.busy}>
            Refresh
          </button>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
