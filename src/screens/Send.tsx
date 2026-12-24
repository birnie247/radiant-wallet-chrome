import { useState } from "react";
import { formatRxd, parseRxd } from "../lib/money";
import { explorerTxUrl } from "../lib/explorer";
import { openExternalUrl } from "../lib/openTab";
import { useBack } from "../lib/back";
import RecipientField, { useRecipient } from "../components/RecipientField";
import { Icon } from "../components/Icon";
import StepMarker from "../components/StepMarker";
import RecentRecipients from "../components/RecentRecipients";
import ChosenRecipient from "../components/ChosenRecipient";
import { PassphraseField, ReviewButtons, useReviewStep } from "../components/ReviewControls";
import { useSendFlow } from "../lib/useSendFlow";
import {
  FEE_TIERS,
  MIN_FEE_RATE,
  broadcast,
  buildPayment,
  describePayment,
  maxSendable,
  type PaymentPlan,
  type ScanResult,
} from "../lib/wallet";
import type { Nav } from "../types";

export default function Send({ nav, initialTo }: { nav: Nav; initialTo?: string }) {
  const { session } = nav;
  const network = session.secrets.network;

  const [amount, setAmount] = useState("");
  const recipient = useRecipient({
    lookupsEnabled: nav.nameLookups,
    initialText: initialTo,
    onLinkAmount: (photons) => setAmount(formatRxd(photons, 8).replace(/,/g, "")),
  });
  const [feeRate, setFeeRate] = useState<bigint>(MIN_FEE_RATE);
  const [linkError, setLinkError] = useState("");
  /** Reviews the signed plan, and the name it pays when its address came from one. */
  const flow = useSendFlow<{ plan: PaymentPlan; paidName: string | null }>(nav, recipient, {
    payment: "payment",
    unconfirmed: "Could not confirm this payment",
    maybeSent:
      "It may still have gone out: confirming again re-sends this same payment, which cannot be paid twice.",
  });
  const { step, reviewing, txid, error, setError, working, checking, settling, backToWho } = flow;

  function review() {
    return flow.review((to, paidName) => ({
      plan: buildPayment({
        scan: session.scan,
        to,
        amount: parseRxd(amount),
        feeRate,
        network,
      }),
      paidName,
    }));
  }

  function useMax() {
    setError("");
    const max = maxSendable(session.scan, feeRate);
    if (max > 0n) setAmount(formatRxd(max, 8).replace(/,/g, ""));
    else setError("Nothing spendable in this wallet");
  }

  // The form behind "Sent" is done with: Back is Close.
  useBack(!!txid, () => {
    nav.openTab("home");
    return true;
  });

  if (txid) {
    return (
      <div className="app">
        <div className="topbar">
          <button className="icon-btn" aria-label="Close" onClick={() => nav.openTab("home")}>
            <Icon name="close" />
          </button>
          <h1>Sent</h1>
        </div>
        <div className="content">
          <div className="success-box">
            {flow.recovered
              ? "Your earlier payment did go out. Nothing new was sent."
              : "Transaction broadcast to the Radiant network."}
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
            It can take a few minutes to confirm — Radiant targets a 5 minute
            block time. Your balance updates on its own once the network sees it.
          </div>
          <button className="btn primary" onClick={() => nav.openTab("home")}>
            Done
          </button>
        </div>
      </div>
    );
  }

  if (reviewing) {
    const { plan, paidName } = reviewing;
    return (
      <ReviewStep
        plan={plan}
        paidName={paidName}
        scan={session.scan}
        working={working}
        error={error}
        onCancel={flow.cancelReview}
        onConfirm={(passphrase) =>
          void flow.confirm(passphrase, async (beforeBroadcast) => {
            await beforeBroadcast(plan.txid);
            return broadcast(session.client, plan);
          })
        }
      />
    );
  }

  if (step === "who") {
    return (
      <div className="app">
        <div className="topbar">
          <button className="icon-btn" aria-label="Back" onClick={nav.back}>
            <Icon name="back" />
          </button>
          <h1>Send RXD</h1>
        </div>

        <div className="content send-step">
          <StepMarker step={1} />
          <RecipientField control={recipient} />

          {error && <div className="error">{error}</div>}

          <RecentRecipients history={nav.history} onPick={recipient.setText} />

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
        <h1>Send RXD</h1>
      </div>

      <div className="content send-step">
        <StepMarker step={2} />
        <ChosenRecipient control={recipient} onChange={backToWho} />

        <div className="field">
          <label>Amount (RXD)</label>
          <input
            className="amount"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.00000000"
            inputMode="decimal"
            autoCorrect="off"
          />
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <div className="hint">
              Available {formatRxd(session.scan.total, 8)} RXD
            </div>
            <button className="btn small ghost" onClick={useMax}>
              Max
            </button>
          </div>
        </div>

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
        </div>

        {error && <div className="error">{error}</div>}

        <div className="spacer" />
        {settling && <div className="hint center">Checking your last payment…</div>}
        <button
          className="btn primary"
          disabled={!recipient.address || !amount || working || settling || checking}
          onClick={() => void review()}
        >
          {checking ? "Checking the name…" : "Review transaction"}
        </button>
      </div>
    </div>
  );
}

function ReviewStep({
  plan,
  paidName,
  scan,
  working,
  error,
  onCancel,
  onConfirm,
}: {
  plan: PaymentPlan;
  paidName: string | null;
  scan: ScanResult;
  working: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: (passphrase: string) => void;
}) {
  // Read from the signed transaction, not from the form it was built from.
  const { outputs, fee } = describePayment(plan, scan);
  const leaving = outputs.filter((o) => !o.own).reduce((sum, o) => sum + o.value, 0n) + fee;
  const control = useReviewStep(working, onCancel, onConfirm);

  return (
    <div className="app">
      <div className="topbar">
        {/* Not while confirming: leaving would not stop the payment, which still goes out. */}
        <button className="icon-btn" aria-label="Back" onClick={onCancel} disabled={working}>
          <Icon name="back" />
        </button>
        <h1>Confirm payment</h1>
      </div>

      <div className="content">
        <StepMarker step={3} />
        <div className="card tight">
          {outputs.map((output, i) => (
            <div className="row" style={i === 0 ? { paddingTop: 0 } : undefined} key={i}>
              <div className="grow">
                <div className="title">
                  {i === 0 ? "Sending to" : output.own ? "Change, back to this wallet" : "Also sending to"}
                </div>
                {i === 0 && paidName && <div className="sub">{paidName}</div>}
                <div className="sub whole">{output.address || "a script that is not an address"}</div>
              </div>
              <div className="value money">{formatRxd(output.value, 8)} RXD</div>
            </div>
          ))}
          <div className="row">
            <div className="grow">
              <div className="title">Network fee</div>
              <div className="sub">{plan.inputsUsed} input(s)</div>
            </div>
            <div className="value money">{formatRxd(fee, 8)}</div>
          </div>
          <div className="row">
            <div className="grow">
              <div className="title">Total leaving this wallet</div>
            </div>
            <div className="value money">{formatRxd(leaving, 8)} RXD</div>
          </div>
        </div>

        {outputs[0]?.own && (
          <div className="notice">
            That is one of your own addresses: the payment comes back to this
            wallet, and only the network fee is spent.
          </div>
        )}

        {error && <div className="error">{error}</div>}

        <div className="spacer" />
        <PassphraseField control={control} placeholder="Re-enter to authorise this payment">
          <div className="hint">
            Required even though the wallet is unlocked — this is what stops a
            hijacked session from spending on your behalf.
          </div>
        </PassphraseField>

        <div className="hint">
          Signed on this device with SIGHASH_ALL|FORKID. A broadcast transaction
          cannot be undone.
        </div>

        <ReviewButtons control={control} />
      </div>
    </div>
  );
}
