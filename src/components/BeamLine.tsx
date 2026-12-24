import { useCallback, useState } from "react";
import type { LineState } from "../lib/lineState";

/** The line of light. Its words stand beside it, see lineWords. */
export default function BeamLine({ state, pulse = 0 }: {
  state: LineState;
  /** Counts the payments that landed. The line pulses once when it changes, not for those before it was drawn. */
  pulse?: number;
}) {
  const [played, setPlayed] = useState(pulse);
  // Reduced motion, switched on, ends it early. React has no prop for that event.
  const line = useCallback((el: HTMLDivElement | null) => {
    el?.addEventListener("animationcancel", () => setPlayed(pulse));
  }, [pulse]);
  return (
    <div
      ref={line}
      key={pulse} // a new element each time, so that its animation starts again
      className={`beam ${state.kind}${pulse === played ? "" : " pulse"}`}
      onAnimationEnd={() => setPlayed(pulse)}
      aria-hidden="true"
    />
  );
}
