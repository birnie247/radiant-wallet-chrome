import { useEffect, useRef, useState } from "react";
import { parseRecipient } from "../lib/recipient";
import { resolveName, sameResolution, type NameResolution } from "../lib/waveNames";
import { Icon } from "./Icon";

export type RecipientState =
  | { kind: "empty" }
  | { kind: "invalid"; reason: string }
  | { kind: "address"; address: string }
  | { kind: "name"; name: string; lookup: "off" | "resolving" | NameResolution; accepted: boolean };

export interface RecipientControl {
  text: string;
  /** Typing, pasting and scanning all come through here. */
  setText: (text: string) => void;
  state: RecipientState;
  /** The address a payment may be built to now, else null. */
  address: string | null;
  /** The name being paid, when the address came from one. */
  payingName: string | null;
  /** "Use this address" on a single answer. */
  accept: () => void;
  /**
   * Look the name up again. False, and the new state shown, if it is not the same.
   * False too if the To field was touched since the render this came from.
   * Once `wanted` says no, a new state is not shown.
   */
  confirmUnchanged: (wanted?: () => boolean) => Promise<boolean>;
}

/** What a screen says when confirmUnchanged is false. */
export const RECIPIENT_CHANGED = "The recipient changed. Check it, then review again.";

const DEBOUNCE_MS = 400;

/**
 * The To field's logic, shared by both Send screens. A name's address is only
 * ever the answer to the name now in the field: a lookup for older text is
 * aborted, and an answer for another name is never shown.
 */
export function useRecipient(options: {
  lookupsEnabled: boolean;
  onLinkAmount?: (photons: bigint) => void;
  initialText?: string;
}): RecipientControl {
  const { lookupsEnabled, onLinkAmount, initialText } = options;
  const [text, setTextState] = useState("");
  // Every change to the To field, even back to the same text, counts one edit:
  // the state for this render, the ref for a re-check that outlives it.
  const [edits, setEdits] = useState(0);
  const editsRef = useRef(0);
  const [found, setFound] = useState<{ name: string; result: NameResolution } | null>(null);
  // The single answer the user accepted; a new answer is not accepted.
  const [accepted, setAccepted] = useState<NameResolution | null>(null);

  function setText(value: string) {
    let next = value;
    if (/^radiant:/i.test(value.trim())) {
      const link = parseRecipient(value);
      if (link.kind === "address" || link.kind === "name") {
        next = link.kind === "address" ? link.address : link.name;
        if (link.amount !== undefined) onLinkAmount?.(link.amount);
      }
    }
    editsRef.current += 1;
    setEdits(editsRef.current);
    setTextState(next);
    setAccepted(null);
  }

  useEffect(() => {
    if (initialText) setText(initialText);
  }, []); // Once, on mount.

  const parsed = text.trim() ? parseRecipient(text) : null;
  const name = parsed?.kind === "name" ? parsed.name : null;

  useEffect(() => {
    setFound(null);
    if (!name || !lookupsEnabled) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      resolveName(name, { signal: controller.signal })
        .then((result) => setFound({ name, result }))
        .catch(() => {
          /* aborted: newer text has taken over */
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [name, lookupsEnabled]);

  let state: RecipientState;
  if (!parsed) state = { kind: "empty" };
  else if (parsed.kind === "invalid") state = { kind: "invalid", reason: parsed.reason };
  else if (parsed.kind === "address") state = { kind: "address", address: parsed.address };
  else {
    const result = found?.name === parsed.name ? found.result : null;
    state = {
      kind: "name",
      name: parsed.name,
      lookup: !lookupsEnabled ? "off" : (result ?? "resolving"),
      accepted: result !== null && result === accepted,
    };
  }

  let address: string | null = null;
  if (state.kind === "address") address = state.address;
  else if (state.kind === "name" && typeof state.lookup === "object") {
    const lookup = state.lookup;
    if (lookup.status === "agreed" || (lookup.status === "single" && state.accepted)) address = lookup.address;
  }

  async function confirmUnchanged(wanted = () => true): Promise<boolean> {
    // The field changed after the render that tapped Review: that is not what was shown.
    if (editsRef.current !== edits) return false;
    if (state.kind === "address") return true;
    if (state.kind !== "name" || typeof state.lookup !== "object" || !lookupsEnabled) return false;
    const shown = state.lookup;
    const now = await resolveName(state.name);
    // The field changed while we asked: that text has its own lookup.
    if (editsRef.current !== edits) return false;
    if (sameResolution(shown, now)) return true;
    if (wanted()) setFound({ name: state.name, result: now });
    return false;
  }

  return {
    text,
    setText,
    state,
    address,
    payingName: address && state.kind === "name" ? state.name : null,
    accept: () => {
      if (state.kind === "name" && typeof state.lookup === "object" && state.lookup.status === "single") {
        setAccepted(state.lookup);
      }
    },
    confirmUnchanged,
  };
}

export function formatDate(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}

export default function RecipientField({ control }: { control: RecipientControl }) {
  const { state } = control;

  return (
    <div className="field">
      <label>To</label>
      <input
        className="mono"
        value={control.text}
        onChange={(e) => control.setText(e.target.value)}
        placeholder="Address or name.rxd"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
      />
      {state.kind === "invalid" && <div className="error">{state.reason}</div>}
      {state.kind === "address" && <div className="hint">Address looks valid <Icon name="check" size={16} /></div>}
      {state.kind === "name" && <NameStatus name={state.name} lookup={state.lookup} accepted={state.accepted} onAccept={control.accept} />}
    </div>
  );
}

function NameStatus({
  name,
  lookup,
  accepted,
  onAccept,
}: {
  name: string;
  lookup: "off" | "resolving" | NameResolution;
  accepted: boolean;
  onAccept: () => void;
}) {
  if (lookup === "off") return <div className="hint">Name lookups are off. Turn them on in Settings.</div>;
  if (lookup === "resolving") return <div className="hint">Looking up {name}…</div>;
  if (lookup.status === "notfound") return <div className="error">No one has registered {name}</div>;
  if (lookup.status === "unavailable") {
    return <div className="error">Couldn't look up {name}. Check your connection, or paste the address</div>;
  }
  if (lookup.status === "conflict") {
    return (
      <div className="error">
        The two lookups disagree about {name}, so it can't be paid by name.
        {lookup.answers.map((a) => (
          <div key={a.host}>
            {a.host}: {a.address === "unregistered" ? "not registered" : a.address}
          </div>
        ))}
      </div>
    );
  }
  return (
    <>
      <div className="card tight">
        <div className="row" style={{ paddingTop: 0 }}>
          <div className="grow">
            <div className="title">{name} pays to</div>
            <div className="sub whole">{lookup.address}</div>
          </div>
        </div>
        {lookup.status === "agreed" && <div className="hint">Both lookups agree</div>}
        {lookup.expires !== undefined && <div className="hint">Registered until {formatDate(lookup.expires)}</div>}
      </div>
      {lookup.inGrace && <div className="notice">This name has expired and is in its 30 day grace period.</div>}
      {lookup.status === "single" && (
        <>
          <div className="notice">
            Only {lookup.answered[0]} answered. Check this address with the person you are paying.
          </div>
          {!accepted && (
            <button className="btn small" onClick={onAccept}>
              Use this address
            </button>
          )}
        </>
      )}
    </>
  );
}
