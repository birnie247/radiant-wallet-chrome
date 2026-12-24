/** Settings, About: the version, and what kind of addresses the wallet uses. */
export default function AboutPage() {
  return (
    <div className="content">
      <div className="card tight">
        <div className="row" style={{ paddingTop: 0 }}>
          <div className="grow">
            <div className="title">Lumen RXD Wallet</div>
            <div className="sub">v{__APP_VERSION__} · non-custodial</div>
          </div>
        </div>
        <div className="row">
          <div className="grow">
            <div className="title">Address type</div>
            <div className="sub">P2PKH base58 (Radiant has no SegWit)</div>
          </div>
        </div>
      </div>
    </div>
  );
}
