import { useState } from "react";
import type { ElectrumClient, NetworkName } from "@radiant-core/sdk";
import {
  addCustomServer,
  canonicalServerUrl,
  parseServerUrl,
  removeServer,
  restoreHiddenServers,
  setPreferredServer,
  type ServerEntry,
} from "../../lib/servers";
import { connect } from "../../lib/wallet";
import { useBack } from "../../lib/back";
import { useSheetFocus } from "../../lib/useSheetFocus";
import type { Nav } from "../../types";

/** Settings, Network: the servers the wallet may use. */
export default function NetworkPage({
  nav,
  servers,
  hiddenCount,
  reloadServers,
  activeServer,
}: {
  nav: Nav;
  servers: ServerEntry[];
  /** How many built-in servers were removed, which hides them. */
  hiddenCount: number;
  reloadServers: () => void;
  /** The server in use, in canonical form. */
  activeServer: string;
}) {
  const network = nav.session.secrets.network;
  const [switching, setSwitching] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [removing, setRemoving] = useState<ServerEntry | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const [serverNote, setServerNote] = useState("");
  const [serverError, setServerError] = useState("");

  async function chooseServer(url: string) {
    if (canonicalServerUrl(url) === activeServer) return;
    setSwitching(url);
    setServerError("");
    setServerNote("");
    setPreferredServer(url);
    try {
      await nav.reconnect();
      setServerNote(`Connected to ${displayName(url)}.`);
    } catch (e) {
      // Keep it visible: a failed switch leaves the wallet on the old server.
      setServerError((e as Error).message);
    } finally {
      setSwitching("");
    }
  }

  /** A server was added in the sheet: activate it only if its test passed. */
  async function handleAdded(entry: ServerEntry) {
    setAddOpen(false);
    reloadServers();
    setServerError("");
    if (!entry.verified) {
      setServerNote(
        `${displayName(entry.url)} added. Tap Use to connect to it.`,
      );
      return;
    }
    setPreferredServer(entry.url);
    setSwitching(entry.url);
    setServerNote(`${displayName(entry.url)} added and now in use.`);
    try {
      await nav.reconnect();
    } catch (e) {
      setServerError((e as Error).message);
    } finally {
      setSwitching("");
    }
  }

  async function confirmRemove() {
    if (!removing) return;
    const target = removing;
    setRemoveError("");
    setRemoveBusy(true);
    try {
      const wasActive = canonicalServerUrl(target.url) === activeServer;
      // Throws (leaving the list untouched) if this is the last server.
      removeServer(network, target.url);
      reloadServers();
      setRemoving(null);
      setServerError("");
      setServerNote(
        wasActive
          ? `${displayName(target.url)} removed — reconnecting to another server…`
          : `${displayName(target.url)} removed.`,
      );
      if (wasActive) {
        setSwitching(target.url);
        try {
          await nav.reconnect();
        } finally {
          setSwitching("");
        }
      }
    } catch (e) {
      setRemoveError((e as Error).message);
    } finally {
      setRemoveBusy(false);
    }
  }

  function restoreDefaults() {
    restoreHiddenServers(network);
    reloadServers();
    setServerError("");
    setServerNote("Built-in servers restored.");
  }

  // Back closes the open sheet, unless its work is under way.
  const removeSheet = useSheetFocus(!!removing);
  useBack(!!removing, () => {
    if (!removeBusy) setRemoving(null);
    return true;
  });

  return (
    <>
      <div className="content">
        <div className="section-title">ElectrumX server</div>
        <div className="card tight">
          {servers.map((server) => {
            const active = canonicalServerUrl(server.url) === activeServer;
            const busyRow = !!switching || !!nav.busy;
            return (
              <div className="row server-row" key={server.url}>
                <div className="grow">
                  <div className="server-url">{displayName(server.url)}</div>
                  <div className="server-meta">
                    {server.custom ? "added by you" : "built in"} ·{" "}
                    {server.verified ? "verified" : "unverified"}
                    {switching === server.url ? " · connecting…" : ""}
                  </div>
                </div>
                <div className="server-actions">
                  <button
                    className={`btn small ${active ? "primary" : ""}`}
                    disabled={active || busyRow}
                    onClick={() => void chooseServer(server.url)}
                  >
                    {active ? "In use" : "Use"}
                  </button>
                  <button
                    className="btn small ghost"
                    disabled={busyRow}
                    aria-label={`Remove ${displayName(server.url)}`}
                    onClick={() => {
                      setRemoveError("");
                      setRemoving(server);
                    }}
                    style={{
                      color: "var(--danger)",
                      borderColor: "var(--danger-30)",
                    }}
                  >
                    Remove
                  </button>
                </div>
              </div>
            );
          })}
          {servers.length === 0 && (
            <div className="row">
              <div className="grow">
                <div className="title">No servers listed</div>
                <div className="sub">add one below to connect</div>
              </div>
            </div>
          )}
        </div>

        <div className="btn-row" style={{ flexWrap: "wrap" }}>
          <button
            className="btn small"
            disabled={!!switching || !!nav.busy}
            onClick={() => {
              setServerError("");
              setServerNote("");
              setAddOpen(true);
            }}
          >
            Add server
          </button>
          {hiddenCount > 0 && (
            <button className="btn small ghost" onClick={restoreDefaults}>
              Restore {hiddenCount} built-in{hiddenCount > 1 ? "s" : ""}
            </button>
          )}
        </div>

        {serverNote && <div className="notice">{serverNote}</div>}
        {serverError && <div className="error">{serverError}</div>}

        <div className="hint">
          Servers only index public chain data and never see your keys. If your
          balance looks wrong, switch servers and refresh. Removing a built-in
          server only hides it — Restore brings it back. Any server you add is
          tried only after the built-in ones unless you tap Use on it.
        </div>
      </div>

      {addOpen && (
        <AddServerSheet
          network={network}
          onClose={() => setAddOpen(false)}
          onAdded={(entry) => void handleAdded(entry)}
        />
      )}

      {removing && (
        <div className="sheet-backdrop" onClick={() => setRemoving(null)}>
          <div
            ref={removeSheet}
            className="sheet"
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="remove-server-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div id="remove-server-title" style={{ fontWeight: 700, fontSize: "var(--text-lg)" }}>Remove server?</div>
            <div className="server-url">{displayName(removing.url)}</div>
            <div className="hint">
              {removing.custom
                ? "You added this server, so removing it deletes it from the list."
                : "This is a built-in server. Removing it hides it — Restore built-in servers brings it back."}
              {canonicalServerUrl(removing.url) === activeServer
                ? " It is the server you are connected to, so the wallet will reconnect to another one."
                : ""}
            </div>
            {removeError && <div className="error">{removeError}</div>}
            <div className="btn-row">
              <button
                className="btn ghost"
                disabled={removeBusy}
                onClick={() => setRemoving(null)}
              >
                Cancel
              </button>
              <button
                className="btn danger"
                disabled={removeBusy}
                onClick={() => void confirmRemove()}
              >
                {removeBusy ? "Removing…" : "Remove"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** `wss://host:port` -> `host:port`, for display only. */
function displayName(url: string): string {
  return url.replace(/^wss:\/\//, "");
}

/** `["ElectrumX 1.3.0", "1.4"]` -> `ElectrumX 1.3.0`. */
function describeVersion(raw: unknown): string {
  if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0];
  return typeof raw === "string" ? raw : "";
}

/**
 * Add a user-supplied ElectrumX endpoint.
 *
 * "Test" is not decoration: the store records `verified` from a real
 * `server.version` handshake, and only a verified server is activated
 * automatically. An untested server is still added, but left inactive, so a typo
 * cannot silently take over the wallet's connection.
 */
function AddServerSheet({
  network,
  onClose,
  onAdded,
}: {
  network: NetworkName;
  onClose: () => void;
  onAdded: (entry: ServerEntry) => void;
}) {
  const [input, setInput] = useState("");
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; detail: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const busy = testing || saving;
  const sheet = useSheetFocus(true);
  useBack(true, () => {
    if (!busy) onClose();
    return true;
  });

  async function testConnection() {
    const parsed = parseServerUrl(input);
    if ("error" in parsed) {
      setTest(null);
      setError(parsed.error);
      return;
    }
    setError("");
    setTest(null);
    setTesting(true);
    const startedAt = Date.now();
    let client: ElectrumClient | undefined;
    try {
      const connection = await connect(network, parsed.url, undefined, {
        // Exactly one candidate: this tests THAT server, not the pool.
        candidates: [parsed.url],
        budgetMs: 12_000,
        connectTimeoutMs: 8_000,
        handshakeTimeoutMs: 4_000,
      });
      client = connection.client;
      // The banner comes from the handshake connect() already performed; asking
      // again would be rejected by ElectrumX as a duplicate server.version.
      const banner = describeVersion(connection.serverVersion);
      setTest({
        ok: true,
        detail: `${banner || "Handshake completed"} in ${Date.now() - startedAt} ms`,
      });
    } catch (e) {
      setTest({ ok: false, detail: (e as Error).message });
    } finally {
      try {
        client?.close();
      } catch {
        /* ignore */
      }
      setTesting(false);
    }
  }

  function save() {
    const parsed = parseServerUrl(input);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    setError("");
    setSaving(true);
    try {
      onAdded(
        addCustomServer(network, parsed.url, { verified: test?.ok === true }),
      );
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={busy ? undefined : onClose}>
      <div
        ref={sheet}
        className="sheet"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-server-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div id="add-server-title" style={{ fontWeight: 700, fontSize: "var(--text-lg)" }}>Add ElectrumX server</div>

        <div className="field">
          <label>Server address</label>
          <input
            className="mono"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setTest(null);
              setError("");
            }}
            placeholder="wss://electrumx.example.org:50022"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
          />
          <div className="hint">
            wss:// only, on the hostname — a certificate cannot prove a bare IP.
            Typing just <span className="mono">electrumx.example.org:50022</span>{" "}
            is treated as wss://.
          </div>
        </div>

        {test?.ok && <div className="success-box">{test.detail}</div>}
        {test && !test.ok && <div className="error">{test.detail}</div>}
        {error && <div className="error">{error}</div>}

        <button
          className="btn"
          disabled={busy || input.trim().length === 0}
          onClick={() => void testConnection()}
        >
          {testing ? "Testing…" : "Test connection"}
        </button>

        <div className="btn-row">
          <button className="btn ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || input.trim().length === 0}
            onClick={save}
          >
            {saving ? "Adding…" : test?.ok ? "Add and use" : "Add"}
          </button>
        </div>

        <div className="hint">
          {test?.ok
            ? "The handshake passed, so this server is used straight away."
            : "Without a test the server is added but not activated — tap Use on its row to switch to it."}
        </div>
      </div>
    </div>
  );
}
