import { useEffect, useLayoutEffect, useState } from "react";
import {
  allServers,
  canonicalServerUrl,
  hiddenServers,
  setCustomServerVerified,
  type ServerEntry,
} from "../lib/servers";
import { useBack } from "../lib/back";
import { Icon, type IconName } from "../components/Icon";
import AboutPage from "./settings/AboutPage";
import BackgroundPage from "./settings/BackgroundPage";
import DisplayPage from "./settings/DisplayPage";
import NamesPage from "./settings/NamesPage";
import NetworkPage from "./settings/NetworkPage";
import SecurityPage from "./settings/SecurityPage";
import WalletPage from "./settings/WalletPage";
import type { Nav, SettingsPage } from "../types";

/** The list, in order. */
const PAGES: { id: SettingsPage; icon: IconName; title: string }[] = [
  { id: "wallet", icon: "wallet", title: "Wallet" },
  { id: "network", icon: "network", title: "Network" },
  { id: "security", icon: "lock", title: "Security" },
  { id: "display", icon: "display", title: "Display" },
  { id: "background", icon: "bell", title: "Background updates" },
  { id: "names", icon: "name", title: "Names" },
  { id: "about", icon: "info", title: "About" },
];

/**
 * The list of settings, or one of its pages. What two pages share, or must
 * happen whichever page is open, is kept here.
 */
export default function Settings({
  nav,
  page,
  setPage,
}: {
  nav: Nav;
  /** The page open, or null for the list. Kept in App.tsx: Settings is not drawn while Send lies on it. */
  page: SettingsPage | null;
  setPage: (page: SettingsPage | null) => void;
}) {
  const { session } = nav;
  const network = session.secrets.network;

  // A page starts at its top. In braces: see App.tsx.
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [page]);
  useBack(page !== null, () => {
    setPage(null);
    return true;
  });

  /**
   * The server list is user-editable, so it is read from the store rather than
   * from a constant. `hiddenCount` drives the "Restore built-in servers" button:
   * removing a curated endpoint hides it instead of destroying the default.
   */
  const [servers, setServers] = useState<ServerEntry[]>(() => allServers(network));
  const [hiddenCount, setHiddenCount] = useState(() => hiddenServers(network).length);

  function reloadServers() {
    setServers(allServers(network));
    setHiddenCount(hiddenServers(network).length);
  }

  /**
   * Canonical form of the live endpoint. `wss://host:443` and `wss://host` are
   * the same server, so the in-use marker and the "already connected" shortcut
   * must compare canonically or the badge silently disappears after a switch
   * between those two spellings.
   */
  const activeServer = canonicalServerUrl(session.endpoint);

  /**
   * `session.endpoint` is only set after a real `server.version` handshake, so
   * being connected to an unverified endpoint the user added IS the proof that it
   * works. Record the measurement once, so the "unverified" badge cannot linger
   * after a successful switch.
   */
  useEffect(() => {
    const current = allServers(network).find(
      (server) => canonicalServerUrl(server.url) === activeServer,
    );
    if (!current?.custom || current.verified) return;
    setCustomServerVerified(network, current.url, true);
    reloadServers();
  }, [network, activeServer]);

  if (page === null) {
    const inside: Record<SettingsPage, string> = {
      wallet: "Balance, next address and address set",
      network: `Connected to ${session.endpoint.replace("wss://", "")}`,
      security: "Passphrase, staying unlocked and the danger zone",
      display: "USD value, theme and hiding the balance",
      background: `Background updates are ${nav.watchEnabled ? "on" : "off"}`,
      names: `Name lookups are ${nav.nameLookups ? "on" : "off"}`,
      about: `Lumen RXD Wallet ${__APP_VERSION__}`,
    };
    return (
      <div className="app">
        <div className="topbar">
          <h1>Settings</h1>
        </div>

        <div className="content">
          <div>
            {PAGES.map(({ id, icon, title }) => (
              <button
                key={id}
                type="button"
                className="row row-button settings-row"
                data-page={id}
                onClick={() => setPage(id)}
              >
                <span className="settings-icon">
                  <Icon name={icon} size={20} />
                </span>
                <span className="grow">
                  <span className="title">{title}</span>
                  <span className="settings-inside">{inside[id]}</span>
                </span>
                <span className="row-chevron">
                  <Icon name="next" size={20} />
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app settings-page">
      <div className="topbar">
        <button className="icon-btn" aria-label="Back" onClick={() => setPage(null)}>
          <Icon name="back" />
        </button>
        <h1>{PAGES.find((p) => p.id === page)?.title}</h1>
      </div>

      {page === "wallet" && <WalletPage nav={nav} />}
      {page === "network" && (
        <NetworkPage
          nav={nav}
          servers={servers}
          hiddenCount={hiddenCount}
          reloadServers={reloadServers}
          activeServer={activeServer}
        />
      )}
      {page === "security" && <SecurityPage nav={nav} />}
      {page === "display" && <DisplayPage nav={nav} />}
      {page === "background" && <BackgroundPage nav={nav} />}
      {page === "names" && <NamesPage nav={nav} />}
      {page === "about" && <AboutPage />}
    </div>
  );
}
