/**
 * Find the `.rxd` names this wallet's addresses hold.
 *
 * One server (the explorer) is asked which names the addresses hold, and its
 * answer is only a hint. Every name is then confirmed with both lookup sources,
 * which must agree on who holds it and where it pays. A request that is not
 * answered well counts as silence, and silence is never read as "no names":
 * the whole result is then "unavailable". No name or address is stored, only
 * the user's choice to show them or not.
 */
import { p2pkhScript, scriptHash } from "@radiant-core/sdk";
import { LABEL } from "./recipient";
import { getItem, setItem } from "./storage";
import { checkAddress, type ScanResult } from "./wallet";
import { LOOKUP_TIMEOUT_MS, resolveName } from "./waveNames";

export const OWNED_URL = "https://rxdexplorer.com/api/wave/owned";
export const OWNED_BATCH = 25;
export const OWNED_MAX_ADDRESSES = 100;
export const OWNED_MAX_NAMES = 20;

/** Names confirmed longer ago than this are not shown. */
export const SHOWN_FOR_MS = 60 * 60_000;

export type OwnName =
  | { name: string; paysYou: true; address: string; expires?: number; inGrace: boolean }
  | { name: string; paysYou: false; address: string };
export type OwnNamesResult = { status: "ok"; names: OwnName[] } | { status: "unavailable" };

/** Past its expiry and not in grace: no longer a way to be paid. */
export const hasEnded = (n: OwnName) =>
  n.paysYou && !n.inGrace && n.expires !== undefined && n.expires * 1000 <= Date.now();

/** Of the names confirmed at `at`, those to show `now`. A clock set back counts as fresh. */
export function shownNames(found: { names: OwnName[]; at: number }, now: number): OwnName[] {
  const { names, at } = found;
  if (now - at > SHOWN_FOR_MS) return [];
  // A name that expired since then is in its grace period, which starts at expiry.
  return names.map((n) =>
    n.paysYou && n.expires !== undefined && n.expires * 1000 > at && n.expires * 1000 <= now
      ? { ...n, inGrace: true }
      : n,
  );
}

/** When, after `now`, time alone next changes what shownNames returns; null when it no longer will. */
export function nextChange(found: { names: OwnName[]; at: number }, now: number): number | null {
  const { names, at } = found;
  const end = at + SHOWN_FOR_MS + 1;
  if (now >= end) return null;
  const expiries = names
    .flatMap((n) => (n.paysYou && n.expires !== undefined ? [n.expires * 1000] : []))
    .filter((ms) => ms > at && ms > now);
  // At most an hour ahead, also when the clock was set back: a timer cannot wait for months.
  return Math.min(end, now + SHOWN_FOR_MS + 1, ...expiries);
}

/** Whether to ask again: 10 minutes after a good check, 1 minute after a failed one. */
export function checkIsDue(
  last: { asked: string; at: number; ok: boolean } | undefined,
  asked: string,
  now: number,
): boolean {
  if (!last || last.asked !== asked) return true;
  // The clock was set back: how long ago the last check was is unknown.
  if (now < last.at) return true;
  return now - last.at >= (last.ok ? 10 * 60_000 : 60_000);
}

/** 22 hex: first 11 bytes of sha256 of the address's P2PKH script. Throws on a bad address. */
export function holderKey(address: string): string {
  // p2pkhScript alone would take a P2SH address.
  if (!checkAddress(address).ok) throw new Error("holderKey: not a Radiant address");
  // An Electrum scripthash is the same digest reversed: turn it back.
  const digest = scriptHash(p2pkhScript(address)).match(/../g)!.reverse().join("");
  return digest.slice(0, 22);
}

/** nextReceive, then used receive addresses, then used change addresses; no repeats; at most 100. */
export function addressesToAsk(scan: Pick<ScanResult, "addresses" | "nextReceive">): string[] {
  const used = (change: number) =>
    scan.addresses.filter((a) => a.used && a.change === change).map((a) => a.key.address);
  return [...new Set([scan.nextReceive.address, ...used(0), ...used(1)])].slice(0, OWNED_MAX_ADDRESSES);
}

/** The names the explorer says these addresses hold. Throws when it is not answered well. */
async function find(
  addresses: string[],
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ label: string; holder: string }[]> {
  // No Content-Type: the string body goes as text/plain, which needs no preflight.
  // No redirects: the addresses go to this URL and nowhere else.
  const res = await fetchImpl(OWNED_URL, {
    method: "POST",
    body: JSON.stringify({ addresses }),
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!res.ok) throw new Error(`the names request failed: ${res.status}`);
  const names = ((await res.json()) as { names?: unknown } | null)?.names;
  if (!Array.isArray(names)) throw new Error("the names answer has no list");
  return names.flatMap((entry) => {
    const { name, owner, status } = (entry ?? {}) as { name?: unknown; owner?: unknown; status?: unknown };
    return typeof name === "string" &&
      LABEL.test(name) &&
      typeof owner === "string" &&
      addresses.includes(owner) &&
      (status === "active" || status === "grace")
      ? [{ label: name, holder: owner }]
      : [];
  });
}

/** Rejects only when the caller's signal aborts. */
export async function findOwnNames(
  asked: readonly string[],
  walletAddresses: ReadonlySet<string>,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<OwnNamesResult> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = options.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const { signal } = options;
  if (signal?.aborted) throw signal.reason;

  const batches: string[][] = [];
  for (let i = 0; i < Math.min(asked.length, OWNED_MAX_ADDRESSES); i += OWNED_BATCH) {
    batches.push(asked.slice(i, Math.min(i + OWNED_BATCH, OWNED_MAX_ADDRESSES)));
  }
  // One controller for all of them: the first that fails, the timeout or the caller stops the rest.
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, timeoutMs);
  signal?.addEventListener("abort", stop);
  let answers: Awaited<ReturnType<typeof find>>[];
  try {
    answers = await Promise.all(batches.map((batch) => find(batch, fetchImpl, controller.signal)));
  } catch {
    stop();
    if (signal?.aborted) throw signal.reason;
    return { status: "unavailable" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
  if (signal?.aborted) throw signal.reason;

  // One entry per name, with every address the finder says holds it.
  const claims = new Map<string, Set<string>>();
  for (const answer of answers) {
    for (const { label, holder } of answer) {
      claims.set(label, (claims.get(label) ?? new Set()).add(holder));
    }
  }

  // By label, so that past the cap the same names are chosen every time.
  const queue = [...claims].sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, OWNED_MAX_NAMES);
  const names: OwnName[] = [];
  let silent = false;
  const confirm = async () => {
    for (let claim = queue.shift(); claim && !silent; claim = queue.shift()) {
      const [label, holders] = claim;
      const name = `${label}.rxd`;
      const r = await resolveName(name, { fetchImpl, signal, timeoutMs });
      if (r.status === "single" || r.status === "unavailable") {
        silent = true;
      } else if (r.status === "agreed" && [...holders].some((a) => holderKey(a) === r.owner)) {
        const { address, expires, inGrace } = r;
        names.push(
          walletAddresses.has(address)
            ? { name, paysYou: true, address, expires, inGrace }
            : { name, paysYou: false, address },
        );
      }
    }
  };
  await Promise.all([confirm(), confirm()]);

  if (silent) return { status: "unavailable" };
  return { status: "ok", names: names.sort((a, b) => (a.name < b.name ? -1 : 1)) };
}

const SHOW_KEY = "rxd.names.showMine";

/** Whether to show the wallet's own names, as chosen in Settings; null when nothing was chosen. */
export function loadShowMyNames(): boolean | null {
  try {
    const stored = getItem(SHOW_KEY);
    return stored === "1" ? true : stored === "0" ? false : null;
  } catch {
    return null;
  }
}

export function saveShowMyNames(enabled: boolean): void {
  try {
    setItem(SHOW_KEY, enabled ? "1" : "0");
  } catch {
    /* ignore storage failure */
  }
}
