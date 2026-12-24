/**
 * Turn a `.rxd` name into a payout address by asking two independent indexers.
 *
 * A wrong answer here would send money to the wrong address, so anything that
 * is not well formed counts as silence, and silence is never read as
 * "unregistered". Only a clean "available" answer says a name is unregistered.
 * Nothing is cached: every call asks again.
 */
import { waveResolve } from "@radiant-core/sdk";
import { getItem, setItem } from "./storage";
import { checkAddress } from "./wallet";

export const NAME_SOURCES = ["https://rxdexplorer.com/api", "https://radiantcore.org/api"] as const;
export const LOOKUP_TIMEOUT_MS = 6_000;

export interface SourceAnswer {
  host: string;
  address: string | "unregistered";
}

export type NameResolution =
  | { status: "agreed"; address: string; owner?: string; expires?: number; inGrace: boolean; answered: string[] }
  | { status: "single"; address: string; expires?: number; inGrace: boolean; answered: string[]; silent: string[] }
  | { status: "conflict"; answers: SourceAnswer[] }
  | { status: "notfound" }
  | { status: "unavailable" };

interface Answer extends SourceAnswer {
  owner?: string;
  expires?: number;
  inGrace: boolean;
}

/** One source's answer, or null when it is silent (failed, slow or malformed). */
async function ask(
  restBase: string,
  name: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<Answer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  callerSignal?.addEventListener("abort", onAbort);
  const host = new URL(restBase).hostname;
  try {
    const r = await waveResolve(name, { restBase, fetchImpl, signal: controller.signal });
    const raw = r.raw as
      | { available?: unknown; expires?: unknown; status?: unknown; owner?: unknown }
      | undefined;
    if (!r.registered) return raw?.available === true ? { host, address: "unregistered", inGrace: false } : null;
    const address = r.address;
    if (typeof address !== "string" || address !== address.trim() || !checkAddress(address).ok) return null;
    const expires = raw?.expires;
    const owner = raw?.owner;
    return {
      host,
      address,
      owner: typeof owner === "string" && /^[0-9a-f]{22}$/.test(owner) ? owner : undefined,
      expires: typeof expires === "number" && Number.isFinite(expires) ? expires : undefined,
      inGrace: raw?.status === "grace",
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onAbort);
  }
}

export async function resolveName(
  name: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<NameResolution> {
  const given = options.fetchImpl ?? globalThis.fetch;
  // Never from the WebView's HTTP cache, whatever headers the servers send.
  const fetchImpl: typeof fetch = (input, init) => given(input, { ...init, cache: "no-store" });
  const timeoutMs = options.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const { signal } = options;
  if (signal?.aborted) throw signal.reason;

  const results = await Promise.all(
    NAME_SOURCES.map((source) => ask(source, name, fetchImpl, timeoutMs, signal)),
  );
  if (signal?.aborted) throw signal.reason;

  const answers = results.filter((a): a is Answer => a !== null);
  const silent = NAME_SOURCES.map((s) => new URL(s).hostname).filter(
    (host) => !answers.some((a) => a.host === host),
  );

  if (answers.length === 0) return { status: "unavailable" };
  if (answers.every((a) => a.address === "unregistered")) return { status: "notfound" };
  if (answers.some((a) => a.address !== answers[0].address)) {
    return { status: "conflict", answers: answers.map(({ host, address }) => ({ host, address })) };
  }

  const address = answers[0].address;
  const expiries = answers.flatMap((a) => (a.expires === undefined ? [] : [a.expires]));
  const settled = {
    address,
    expires: expiries.length ? Math.min(...expiries) : undefined,
    inGrace: answers.some((a) => a.inGrace),
    answered: answers.map((a) => a.host),
  };
  if (silent.length > 0) return { status: "single", ...settled, silent };
  // Who holds the name is only passed on when every source says the same.
  const owner = answers.every((a) => a.owner === answers[0].owner) ? answers[0].owner : undefined;
  return { status: "agreed", ...settled, owner };
}

/** Same status and, where there is one, the same address. */
export function sameResolution(a: NameResolution, b: NameResolution): boolean {
  if (a.status !== b.status) return false;
  if ((a.status === "agreed" || a.status === "single") && (b.status === "agreed" || b.status === "single")) {
    return a.address === b.address;
  }
  return true;
}

const LOOKUPS_KEY = "rxd.names.lookups";

/** Whether names may be looked up. On unless the user switched it off in Settings. */
export function loadNameLookups(): boolean {
  try {
    return getItem(LOOKUPS_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveNameLookups(enabled: boolean): void {
  try {
    setItem(LOOKUPS_KEY, enabled ? "1" : "0");
  } catch {
    /* ignore storage failure */
  }
}
