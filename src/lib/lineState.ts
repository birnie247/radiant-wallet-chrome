/** The line of light under the balance: lit only while everything checked holds. */
export type LineState =
  | { kind: "verified"; tip: number }
  | { kind: "checking" }
  | { kind: "off"; cause: "unverified" | "disagree" | "stale" };

/** Which state the line is in. The values are the ones on Nav, see types.ts. */
export function lineState(input: {
  spv: { ok: boolean; tip: number; checked: number; reason: string } | null;
  spvProofs: { checked: number; proven: number } | null;
  tipDrift: number | null;
  maxTipDrift: number;
  refreshError: string;
  reloadMissed: boolean;
  historyMissing: boolean;
}): LineState {
  const { spv, spvProofs, tipDrift, maxTipDrift, refreshError, reloadMissed, historyMissing } = input;
  const stale = !!refreshError || reloadMissed || historyMissing;
  if (!spv) return stale ? { kind: "off", cause: "stale" } : { kind: "checking" };
  if (!spv.ok) return { kind: "off", cause: "unverified" };
  if (!spvProofs) return { kind: "checking" };
  if (spvProofs.proven < spvProofs.checked) return { kind: "off", cause: "unverified" };
  if (tipDrift !== null && tipDrift > maxTipDrift) return { kind: "off", cause: "disagree" };
  if (stale) return { kind: "off", cause: "stale" };
  return { kind: "verified", tip: spv.tip };
}

const CAUSES = {
  unverified: "Not verified",
  disagree: "Servers disagree",
  stale: "Not refreshed",
};

/** The words beside the line, so that its colour is never the only signal. */
export function lineWords(state: LineState): string {
  if (state.kind === "checking") return "Checking the chain…";
  if (state.kind === "off") return CAUSES[state.cause];
  // One grouping everywhere, as formatRxd has.
  return `Chain verified to block ${state.tip.toLocaleString("en-US")}`;
}
