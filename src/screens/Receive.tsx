import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { copyText } from "../lib/clipboard";
import { formatRxd, HIDDEN_AMOUNT, shortId } from "../lib/money";
import { hasEnded } from "../lib/ownNames";
import { formatDate } from "../components/RecipientField";
import { Icon } from "../components/Icon";
import type { Nav } from "../types";

/** Said under a name from 30 days before it expires. */
function expiryWarning(expires: number | undefined, inGrace: boolean): string | null {
  if (inGrace) return "This name has expired and is in its 30 day grace period.";
  if (expires === undefined) return null;
  const days = Math.floor((expires - Date.now() / 1000) / 86_400);
  if (days >= 30) return null;
  const when = days <= 0 ? "today" : `in ${days} day${days === 1 ? "" : "s"}`;
  return `Expires ${when}. Lumen cannot renew names yet.`;
}

export default function Receive({ nav }: { nav: Nav }) {
  const address = nav.session.scan.nextReceive.address;
  const path = nav.session.scan.nextReceive.path;
  const [qr, setQr] = useState("");
  const [copied, setCopied] = useState(false);
  const [copiedName, setCopiedName] = useState<string | null>(null);
  const paying = nav.ownNames.filter((n) => n.paysYou);
  const canBePaid = paying.some((n) => !hasEnded(n));
  const elsewhere = nav.ownNames.filter((n) => !n.paysYou);

  // Which address was just copied, so the row can say so for a moment.
  const [copiedAddress, setCopiedAddress] = useState<string | null>(null);

  // Compose per-address totals from the UTXO set we already hold.
  const perAddress = new Map<string, bigint>();
  for (const u of nav.session.scan.utxos) {
    perAddress.set(u.ownerAddress, (perAddress.get(u.ownerAddress) ?? 0n) + u.value);
  }

  useEffect(() => {
    let alive = true;
    QRCode.toDataURL(address, {
      margin: 1,
      width: 640,
      errorCorrectionLevel: "M",
      color: { dark: "#000000", light: "#ffffff" },
    })
      .then((url) => {
        if (alive) setQr(url);
      })
      .catch(() => {
        /* QR is a nicety; the address text is always shown */
      });
    return () => {
      alive = false;
    };
  }, [address]);

  async function copy() {
    // Clipboard unavailable: the address is still on screen to read.
    if (!(await copyText(address))) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  async function copyName(name: string) {
    if (!(await copyText(name))) return;
    setCopiedName(name);
    window.setTimeout(() => setCopiedName((current) => (current === name ? null : current)), 1600);
  }

  // Copying needs the whole address, not the ellipsised label, and only claims
  // success when the clipboard write actually succeeded.
  async function copyAddress(address: string) {
    if (!(await copyText(address))) return;
    setCopiedAddress(address);
    window.setTimeout(() => {
      setCopiedAddress((current) => (current === address ? null : current));
    }, 1600);
  }

  return (
    <div className="app">
      <div className="topbar">
        <button className="icon-btn" aria-label="Back" onClick={nav.back}>
          <Icon name="back" />
        </button>
        <h1>Receive RXD</h1>
      </div>

      <div className="content">
        <div className="qr-wrap">{qr ? <img src={qr} alt={address} /> : null}</div>

        <div className="address-box">{address}</div>

        <button className="btn primary" onClick={copy}>
          {copied ? <>Copied <Icon name="check" size={16} /></> : "Copy address"}
        </button>

        {canBePaid && <div className="section-title plain">Or get paid by name</div>}
        {paying.map((n) => {
          const ended = hasEnded(n);
          const warning = ended ? "This name's registration has ended." : expiryWarning(n.expires, n.inGrace);
          return (
            <div key={n.name} className="card tight own-name">
              <div className="row" style={{ paddingTop: 0 }}>
                <div className="grow">
                  <div className="title">{n.name}</div>
                </div>
                {!ended && (
                  <button
                    className="btn small"
                    aria-label={copiedName === n.name ? `Copied ${n.name}` : `Copy ${n.name}`}
                    onClick={() => void copyName(n.name)}
                  >
                    {copiedName === n.name ? <>Copied <Icon name="check" size={16} /></> : "Copy name"}
                  </button>
                )}
              </div>
              <div className="hint">Pays {n.address}, an address in this wallet.</div>
              {!ended && n.expires !== undefined && (
                <div className="hint">Registered until {formatDate(n.expires)}</div>
              )}
              {warning && <div className="notice">{warning}</div>}
            </div>
          );
        })}
        {canBePaid && (
          <>
            <div className="hint">
              A name always pays the same address, so people who pay it can see each other's
              payments. The address above is new each time.
            </div>
            <div className="hint">
              Anyone can send a name to your wallet. Hand out only a name you registered yourself.
            </div>
          </>
        )}
        {elsewhere.map((n) => (
          <div key={n.name} className="hint held-name">
            You hold {n.name}, but it pays {n.address}, which is not in this wallet. Payments to it do not arrive here.
          </div>
        ))}

        {perAddress.size > 0 && (
          <>
            <div className="section-title plain">Funds by address</div>
            <div>
              {[...perAddress.entries()].map(([address, value]) => {
                const copied = copiedAddress === address;
                return (
                  <button
                    key={address}
                    type="button"
                    className="row row-button"
                    onClick={() => void copyAddress(address)}
                    title={address}
                    aria-label={
                      copied
                        ? `Address ${address} copied`
                        : `Copy address ${address}`
                    }
                  >
                    <div className="grow">
                      <div className="sub">{shortId(address, 12, 10)}</div>
                    </div>
                    <div className="value money">{nav.hideBalance ? HIDDEN_AMOUNT : formatRxd(value, 6)}</div>
                    <span
                      className={copied ? "copy-tag copied" : "copy-tag"}
                      aria-hidden="true"
                    >
                      {copied ? <>copied <Icon name="check" size={12} /></> : "copy"}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="hint">Tap an address to copy the full value.</div>
          </>
        )}

        <div className="card tight">
          <div className="row" style={{ paddingTop: 0, paddingBottom: 0 }}>
            <div className="grow">
              <div className="title">Derivation path</div>
              <div className="sub">{path}</div>
            </div>
          </div>
        </div>

        <div className="hint">
          Send only <strong>Radiant (RXD)</strong> to this address. It is a
          legacy base58 P2PKH address — Radiant has no SegWit and no bech32
          addresses, so nothing starting with <code>bc1</code>.
        </div>

        <div className="notice">
          This is a fresh address that has never received funds. Reusing
          addresses weakens your privacy on a public ledger — come back here for
          a new one after each payment arrives.
        </div>
      </div>
    </div>
  );
}
