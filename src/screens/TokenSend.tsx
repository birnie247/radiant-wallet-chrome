import { useRef, useState } from "react";
import { formatRxd, formatTokenUnits, parseTokenUnits, shortId } from "../lib/money";
import { explorerTxUrl } from "../lib/explorer";
import { openExternalUrl } from "../lib/openTab";
import { useBack } from "../lib/back";
import { useSendFlow } from "../lib/useSendFlow";
import { FEE_TIERS, MIN_FEE_RATE } from "../lib/wallet";
import {
  estimateTokenSendFee,
  sendFtAmount,
  sendWholeToken,
} from "../lib/glyphs";
import TokenIcon from "../components/TokenIcon";
import RecipientField, { useRecipient } from "../components/RecipientField";
import { Icon } from "../components/Icon";
import StepMarker from "../components/StepMarker";
import RecentRecipients from "../components/RecentRecipients";
import ChosenRecipient from "../components/ChosenRecipient";
import { PassphraseField, ReviewButtons, useReviewStep } from "../components/ReviewControls";
import type { Nav } from "../types";
import type { TokenBalance } from "../lib/glyphs";

export default function TokenSend({
  nav,
  token,
  initialTo,
}: {
  nav: Nav;
  token: TokenBalance;
  initialTo?: string;
}) {
  const { session } = nav;
  const network = session.secrets.network;
  const isNft = token.kind === "nft";
  const name = token.metadata?.name ?? token.metadata?.ticker ?? "<Unnamed glyph>";

  // A scanned or pasted link's amount is in RXD, which means nothing for a token.
  const [linkAmountDropped, setLinkAmountDropped] = useState(false);
  const recipient = useRecipient({
    lookupsEnabled: nav.nameLookups,
    initialText: initialTo,
    onLinkAmount: () => setLinkAmountDropped(true),
  });
  /** Change To. The note is about the text that was in it. */
  function setTo(text: string) {
    setLinkAmountDropped(false);
    recipient.setText(text);
  }
  const [amount, setAmount] = useState("");
  const [feeRate, setFeeRate] = useState<bigint>(MIN_FEE_RATE);
  const [linkError, setLinkError] = useState("");
  /** Reviews who is paid: the address as it stood when it opened, and the name it came from. */
  const flow = useSendFlow<{ address: string; name: string | null }>(nav, recipient, {
    payment: "transfer",
    unconfirmed: "Could not confirm this send",
    maybeSent: "It may still have gone out: Review transfer checks before anything is sent again.",
  });
  const { step, reviewing: payee, txid, error, setError, working, checking, settling, backToWho } = flow;

  // The form behind "Sent" is done with: Back is Close.
  useBack(!!txid, () => {
    nav.openTab("tokens");
    return true;
  });

  function parseAmountSafe(): bigint | null {
    if (isNft) return token.amount;
    try {
      return parseTokenUnits(amount);
    } catch {
      return null;
    }
  }

  /** Flight-check before the review opens, and again before anything is signed. */
  function preflight(): { amount: bigint; error: string } {
    const parsed = parseAmountSafe();
    if (!parsed || parsed <= 0n) {
      return { amount: 0n, error: isNft ? "You no longer hold this token" : "Enter a whole number of base units" };
    }
    if (!isNft && parsed > token.amount) {
      return {
        amount: parsed,
        error: `You hold ${formatTokenUnits(token.amount)} of this token`,
      };
    }
    return { amount: parsed, error: "" };
  }
  // The amount can be edited while Review waits: what opens is checked as it then stands.
  const latestPreflight = useRef(preflight);
  latestPreflight.current = preflight;

  async function openReview() {
    const { error: e } = preflight();
    // A token that is gone may have left with an earlier transfer whose answer was
    // lost: flow.review asks about that first, and then says what this found.
    if (e && token.amount > 0n) {
      setError(e);
      return;
    }
    await flow.review((address, paidName) => {
      const { error: now } = latestPreflight.current();
      if (now) throw new Error(now);
      return { address, name: paidName };
    });
  }

  async function performSend(secret: string) {
    const { amount: parsed, error: preflightError } = preflight();
    if (!payee) return;
    if (preflightError) {
      setError(preflightError);
      flow.closeReview();
      return;
    }
    await flow.confirm(secret, async (beforeBroadcast) => {
      try {
        // Both helpers broadcast internally, so there is no second broadcast
        // step — and no window where a signed toxic transaction sits in memory.
        const sent =
          isNft || parsed === token.amount
            ? await sendWholeToken({
                client: session.client,
                scan: session.scan,
                token,
                to: payee.address,
                feeRate,
                network,
                beforeBroadcast,
              })
            : await sendFtAmount({
                client: session.client,
                scan: session.scan,
                token,
                to: payee.address,
                amount: parsed,
                feeRate,
                network,
                beforeBroadcast,
              });
        return sent.txid;
      } catch (e) {
        // Nothing signed is kept to send again: another try starts from the form.
        flow.closeReview();
        throw e;
      }
    });
  }

  function useMax() {
    if (isNft) return;
    setAmount(token.amount.toString());
  }

  if (txid) {
    return (
      <div className="app">
        <div className="topbar">
          <button className="icon-btn" aria-label="Close" onClick={() => nav.openTab("tokens")}>
            <Icon name="close" />
          </button>
          <h1>Sent</h1>
        </div>
        <div className="content">
          <div className="success-box">
            {flow.recovered
              ? "Your earlier transfer did go out. Nothing new was sent."
              : "Token transaction broadcast."}
          </div>
          <div className="card">
            <div className="balance-label">Transaction ID</div>
            <div className="address-box" style={{ textAlign: "left" }}>
              {txid}
            </div>
          </div>
          {explorerTxUrl(txid) && (
            <button
              className="btn"
              onClick={() => {
                const url = explorerTxUrl(txid);
                setLinkError("");
                if (url) void openExternalUrl(url).catch((e) => setLinkError((e as Error).message));
              }}
            >
              View on explorer <Icon name="external" size={16} />
            </button>
          )}
          {linkError && <div className="error">{linkError}</div>}
          <div className="hint">
            The output carrying {name} is now owned by the recipient. Your
            balance updates on the next refresh.
          </div>
          <button className="btn primary" onClick={() => nav.openTab("home")}>
            Done
          </button>
        </div>
      </div>
    );
  }

  const pre = preflight();
  const estFee = estimateTokenSendFee(
    session.scan,
    token,
    isNft ? null : pre.amount || null,
    feeRate,
  );

  if (payee) {
    return (
      <TokenReviewStep
        token={token}
        name={name}
        payee={payee}
        amount={pre.amount}
        estFee={estFee}
        working={working}
        error={error}
        onCancel={flow.cancelReview}
        onConfirm={(passphrase) => void performSend(passphrase)}
      />
    );
  }

  // Which token is being sent, on both steps of the form.
  const tokenCard = (
    <div className="card tight">
      <div className="row" style={{ paddingTop: 0 }}>
        <TokenIcon token={token} size={36} />
        <div className="grow">
          <div className="title">{name}</div>
          <div className="sub">
            {isNft
              ? `Whole token · ${formatRxd(token.lockedPhotons, 8)} RXD inside`
              : `You hold ${formatTokenUnits(token.amount)}`}
          </div>
        </div>
      </div>
    </div>
  );

  if (step === "who") {
    return (
      <div className="app">
        <div className="topbar">
          <button className="icon-btn" aria-label="Back" onClick={nav.back}>
            <Icon name="back" />
          </button>
          <h1>Send token</h1>
        </div>

        <div className="content send-step">
          <StepMarker step={1} />
          {tokenCard}
          <RecipientField control={{ ...recipient, setText: setTo }} />
          {linkAmountDropped && (
            <div className="hint">The amount in that link is in RXD and was not used.</div>
          )}

          {error && <div className="error">{error}</div>}

          <RecentRecipients history={nav.history} onPick={setTo} />

          <div className="spacer" />
          <button className="btn primary" disabled={!recipient.address} onClick={flow.toAmount}>
            Next
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <div className="topbar">
        <button className="icon-btn" aria-label="Back" onClick={backToWho}>
          <Icon name="back" />
        </button>
        <h1>Send token</h1>
      </div>

      <div className="content send-step">
        <StepMarker step={2} />
        {tokenCard}
        <ChosenRecipient control={recipient} onChange={backToWho} />

        {!isNft && (
          <div className="field">
            <label>Amount (base units)</label>
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0"
              inputMode="numeric"
              autoCorrect="off"
            />
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <div className="hint">Whole base units</div>
              <button className="btn small ghost" onClick={useMax}>
                Max
              </button>
            </div>
          </div>
        )}

        <div className="field">
          <label>Network fee</label>
          <div className="btn-row">
            {FEE_TIERS.map((tier) => (
              <button
                key={tier.label}
                className={`btn small ${feeRate === tier.rate ? "primary" : ""}`}
                style={{ flex: 1 }}
                onClick={() => setFeeRate(tier.rate)}
                title={tier.note}
              >
                {tier.label}
              </button>
            ))}
          </div>
          <div className="hint">
            Paid from your ordinary RXD balance — the token output is never
            spent as a fee, so the token cannot be burned by sending it.
          </div>
        </div>

        {error && <div className="error">{error}</div>}

        <div className="spacer" />
        {settling && <div className="hint center">Checking your last transfer…</div>}
        <button
          className="btn primary"
          disabled={!recipient.address || working || settling || checking || (!isNft && !amount)}
          onClick={() => void openReview()}
        >
          {checking ? "Checking the name…" : "Review transfer"}
        </button>
      </div>
    </div>
  );
}

function TokenReviewStep({
  token,
  name,
  payee,
  amount,
  estFee,
  working,
  error,
  onCancel,
  onConfirm,
}: {
  token: TokenBalance;
  name: string;
  payee: { address: string; name: string | null };
  amount: bigint;
  estFee: bigint | null;
  working: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: (passphrase: string) => void;
}) {
  const isNft = token.kind === "nft";
  const control = useReviewStep(working, onCancel, onConfirm);

  return (
    <div className="app">
      <div className="topbar">
        {/* Not while confirming: leaving would not stop the transfer, which still goes out. */}
        <button className="icon-btn" aria-label="Back" onClick={onCancel} disabled={working}>
          <Icon name="back" />
        </button>
        <h1>Confirm token transfer</h1>
      </div>

      <div className="content">
        <StepMarker step={3} />
        <div className="card tight">
          <div className="row" style={{ paddingTop: 0 }}>
            <TokenIcon token={token} size={32} />
            <div className="grow">
              <div className="title">{name}</div>
              <div className="sub">{shortId(token.refDisplay, 14, 8)}</div>
            </div>
            <div className="value">
              {isNft ? "1 whole token" : `${formatTokenUnits(amount)} units`}
            </div>
          </div>
          <div className="row">
            <div className="grow">
              <div className="title">To</div>
              {payee.name && <div className="sub">{payee.name}</div>}
              <div className="sub whole">{payee.address}</div>
            </div>
          </div>
          {isNft && token.lockedPhotons > 0n && (
            <div className="row">
              <div className="grow">
                <div className="title">RXD inside the token</div>
                <div className="sub whole">Goes to the recipient with it</div>
              </div>
              <div className="value money">{formatRxd(token.lockedPhotons, 8)} RXD</div>
            </div>
          )}
          <div className="row">
            <div className="grow">
              <div className="title">Est. network fee</div>
              <div className="sub">
                {estFee === null
                  ? "unavailable — check fee balance"
                  : amount === token.amount
                    ? "whole-balance send"
                    : "partial send"}
              </div>
            </div>
            <div className={estFee === null ? "value" : "value money"}>
              {estFee === null ? "—" : `≈ ${formatRxd(estFee, 8)} RXD`}
            </div>
          </div>
        </div>

        {error && <div className="error">{error}</div>}

        <div className="spacer" />
        <PassphraseField control={control} placeholder="Re-enter to authorise this transfer" />

        <div className="hint">
          Signed on this device. A broadcast token transfer cannot be
          undone — the recipient becomes the owner immediately.
        </div>

        <ReviewButtons control={control} />
      </div>
    </div>
  );
}
