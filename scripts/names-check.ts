/**
 * Offline unit checks for the 1.6 scan-and-pay-a-name work.
 *
 * Built with vite.names-check.config.ts and run on node, the same way as
 * scripts/glyph-helper-check.ts. Each task appends its own section below;
 * the final "ALL NAME CHECKS PASSED" line and the exit code stay at the end.
 */
import type { DerivedKey } from "@radiant-core/sdk";
import { parseRecipient, type Recipient } from "../src/lib/recipient";
import {
  addressesToAsk,
  checkIsDue,
  findOwnNames,
  holderKey,
  loadShowMyNames,
  nextChange,
  OWNED_BATCH,
  OWNED_MAX_ADDRESSES,
  OWNED_MAX_NAMES,
  OWNED_URL,
  SHOWN_FOR_MS,
  shownNames,
  type OwnName,
  type OwnNamesResult,
} from "../src/lib/ownNames";
import { isDefaultOperator } from "../src/lib/servers";
import * as storage from "../src/lib/storage";
import { checkAddress } from "../src/lib/wallet";
import { loadNameLookups, resolveName, sameResolution, type NameResolution } from "../src/lib/waveNames";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  " + detail : ""}`);
  if (!ok) failures++;
}

const A = "18qiat9Kff5niCcincht6efD8HhFfzL1AJ";

// ----------------------------------------------------------- parseRecipient -

const isAddress = (r: Recipient, amount?: bigint) =>
  r.kind === "address" &&
  r.address === A &&
  r.amount === amount &&
  ("amount" in r) === (amount !== undefined);
const isName = (r: Recipient, name: string, amount?: bigint) =>
  r.kind === "name" &&
  r.name === name &&
  r.amount === amount &&
  ("amount" in r) === (amount !== undefined);
const invalidWith = (input: string, part = "") => {
  const r = parseRecipient(input);
  return r.kind === "invalid" && r.reason.length > 0 && r.reason.includes(part);
};

check("a bare address", isAddress(parseRecipient(A)));
check("an address with spaces and a newline around it", isAddress(parseRecipient("  " + A + "\n")));
check("radiant: link", isAddress(parseRecipient(`radiant:${A}`)));
check("RADIANT: link", isAddress(parseRecipient(`RADIANT:${A}`)));
check("label and message are ignored", isAddress(parseRecipient(`Radiant:${A}?label=Shop&message=hi`)));
check("amount 1.5", isAddress(parseRecipient(`radiant:${A}?amount=1.5`), 150_000_000n));
check("amount 0.00000001", isAddress(parseRecipient(`radiant:${A}?amount=0.00000001`), 1n));
for (const bad of ["", "0", "abc", "-1", "1e3", "1,5", "1.123456789"]) {
  check(`amount=${JSON.stringify(bad)} is invalid`, invalidWith(`radiant:${A}?amount=${bad}`));
}
check("two amounts are invalid", invalidWith(`radiant:${A}?amount=1&amount=2`));
check("a req- parameter is invalid", invalidWith(`radiant:${A}?req-foo=1`), "");
check("req- reason says the wallet does not understand it", invalidWith(`radiant:${A}?req-foo=1`, "does not understand"));
check("radiant: with nothing is invalid", invalidWith("radiant:"));
check("radiant:// is invalid", invalidWith(`radiant://${A}`));
check("a link target with stray whitespace is invalid", invalidWith(`radiant: ${A}`));

check("ryan.rxd", isName(parseRecipient("ryan.rxd"), "ryan.rxd"));
check("Ryan.RXD is lowercased", isName(parseRecipient("Ryan.RXD"), "ryan.rxd"));
check("RYAN.RXD is ryan.rxd", isName(parseRecipient("RYAN.RXD"), "ryan.rxd"));
check("a Kelvin sign is not read as k", invalidWith("\u212Aryan.rxd"));
check(" ryan.rxd  trimmed", isName(parseRecipient(" ryan.rxd "), "ryan.rxd"));
check("name in a link with an amount", isName(parseRecipient("radiant:ryan.rxd?amount=2"), "ryan.rxd", 200_000_000n));
check("a.rxd (1-character label)", isName(parseRecipient("a.rxd"), "a.rxd"));
check("a-b.rxd", isName(parseRecipient("a-b.rxd"), "a-b.rxd"));
// Two-character names are registered and resolve (ai, us, cz, 67).
check("ai.rxd (2-character label)", isName(parseRecipient("ai.rxd"), "ai.rxd"));
check("67.rxd (2-digit label)", isName(parseRecipient("67.rxd"), "67.rxd"));
check("the reason gives the real length, 1 to 63", invalidWith("a_b.rxd", "1 to 63"));
// The indexer refuses a double hyphen anywhere, except after the Punycode prefix.
check("my--name.rxd: a double hyphen is invalid", invalidWith("my--name.rxd"));
check("a--.rxd is invalid", invalidWith("a--.rxd"));
check("xn--80ak6aa92e.rxd: the Punycode prefix is a name", isName(parseRecipient("xn--80ak6aa92e.rxd"), "xn--80ak6aa92e.rxd"));
const l63 = "a".repeat(63);
check("63-character label", isName(parseRecipient(`${l63}.rxd`), `${l63}.rxd`));
for (const bad of ["-ab.rxd", "ab-.rxd", "a_b.rxd", `${"a".repeat(64)}.rxd`, ".rxd"]) {
  check(`${bad.length > 20 ? bad.slice(0, 8) + "…" : bad} is invalid`, invalidWith(bad));
}
check("mail.alice.rxd: names inside names", invalidWith("mail.alice.rxd", "names inside names"));
check("Cyrillic look-alike", invalidWith("r\u0443an.rxd"));
check("zero-width space", invalidWith("ryan.rxd\u200b"));
check("NUL inside a name", invalidWith("ry\u0000an.rxd"));
check("bare word is not a name", invalidWith("ryan") && parseRecipient("ryan").kind !== "name");

check("bitcoin: link", invalidWith("bitcoin:1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", "Bitcoin"));
check("bitcoincash: link", invalidWith("bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a", "Bitcoin Cash"));
check("ethereum: link", invalidWith("ethereum:0x52908400098527886E0F7030069857D2E4169EE7", "Ethereum"));
check("bare 0x address", invalidWith("0x52908400098527886E0F7030069857D2E4169EE7", "Ethereum"));
check("bc1 address", invalidWith("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "Bitcoin"));
check("https link", invalidWith("https://example.com/pay", "web link"));

const p2sh = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
const p2shCheck = checkAddress(p2sh);
check("P2SH passes checkAddress's message through",
  !p2shCheck.ok && invalidWith(p2sh, p2shCheck.error));
const testnet = "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn";
const testnetCheck = checkAddress(testnet);
check("testnet passes checkAddress's message through",
  !testnetCheck.ok && invalidWith(testnet, testnetCheck.error));
check("NUL inside an address", invalidWith(A.slice(0, 5) + "\u0000" + A.slice(5)));
check("empty", invalidWith(""));
check("spaces only", invalidWith("   "));
check("513 characters", invalidWith("x".repeat(513)));
{
  const t0 = performance.now();
  const r = parseRecipient("x".repeat(100_000));
  const ms = performance.now() - t0;
  check("100,000 characters is invalid and fast", r.kind === "invalid" && ms < 50, `${ms.toFixed(1)} ms`);
}

// ------------------------------------------------------------- resolveName -

const B = "1HVCkGptuE3Xpy1AHF7UzjA1ULMnLwbMoB";
const EXPLORER = "rxdexplorer.com";
const RADIANTCORE = "radiantcore.org";
const REG = (address: string, extra: Record<string, unknown> = {}) => ({
  name: "ryan",
  available: false,
  resolved: true,
  target: address,
  ...extra,
});
const UNREG = { name: "ryan", available: true, resolved: false };

type Reply = object | number | "hang" | "throw" | { text: string; status?: number };

/**
 * A fetchImpl that answers from a table, by full URL or else by host, and
 * records what it was asked.
 */
function fakeFetch(table: Record<string, Reply>) {
  const asked: string[] = [];
  const aborted: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    asked.push(url);
    inits.push(init);
    const host = new URL(url).hostname;
    const reply = table[url] ?? table[host];
    if (reply === "throw") return Promise.reject(new TypeError("network down"));
    if (reply === "hang") {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted.push(host);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }
    if (typeof reply === "number") return Promise.resolve(new Response("{}", { status: reply }));
    if ("text" in reply) return Promise.resolve(new Response(reply.text as string, { status: (reply.status as number) ?? 200 }));
    return Promise.resolve(new Response(JSON.stringify(reply), { status: 200 }));
  }) as unknown as typeof fetch;
  return { fetchImpl, asked, aborted, inits };
}

const resolveWith = (explorer: Reply, radiantcore: Reply, timeoutMs?: number) =>
  resolveName("ryan.rxd", {
    fetchImpl: fakeFetch({ [EXPLORER]: explorer, [RADIANTCORE]: radiantcore }).fetchImpl,
    timeoutMs,
  });
const both = (r: NameResolution) => r.status === "agreed" && r.answered.length === 2 &&
  r.answered.includes(EXPLORER) && r.answered.includes(RADIANTCORE);
const singleOn = (r: NameResolution, answered: string, silent: string, address = A) =>
  r.status === "single" && r.address === address &&
  r.answered.length === 1 && r.answered[0] === answered &&
  r.silent.length === 1 && r.silent[0] === silent;

{
  const r = await resolveWith(REG(A), REG(A));
  check("both agree", r.status === "agreed" && r.address === A && both(r) && r.inGrace === false);
}
{
  const r = await resolveWith(REG(A, { expires: 1836648000 }), REG(A, { expires: 1836600000 }));
  check("agreed: expires is the earlier one", r.status === "agreed" && r.expires === 1836600000);
}
{
  const r = await resolveWith(REG(A, { status: "grace" }), REG(A));
  check("agreed: grace on one side is grace", r.status === "agreed" && r.inGrace === true);
}
{
  const r = await resolveWith(REG(A), REG(B));
  check("two different addresses conflict", r.status === "conflict" && r.answers.length === 2 &&
    r.answers.some((a) => a.host === EXPLORER && a.address === A) &&
    r.answers.some((a) => a.host === RADIANTCORE && a.address === B));
}
{
  const r = await resolveWith(REG(A), UNREG);
  check("address against unregistered conflicts", r.status === "conflict" && r.answers.length === 2 &&
    r.answers.some((a) => a.host === RADIANTCORE && a.address === "unregistered"));
}
check("radiantcore 502 leaves a single", singleOn(await resolveWith(REG(A), 502), EXPLORER, RADIANTCORE));
check("explorer 404 leaves a single", singleOn(await resolveWith(404, REG(A)), RADIANTCORE, EXPLORER));
{
  const t0 = performance.now();
  const r = await resolveWith(REG(A), "hang", 50);
  const ms = performance.now() - t0;
  check("a hanging source times out into a single", singleOn(r, EXPLORER, RADIANTCORE) && ms < 1000,
    `${ms.toFixed(0)} ms`);
}
check("both unregistered", (await resolveWith(UNREG, UNREG)).status === "notfound");
check("unregistered and one thrown is notfound", (await resolveWith(UNREG, "throw")).status === "notfound");
check("500 and a throw is unavailable", (await resolveWith(500, "throw")).status === "unavailable");
check("a P2SH target is silence",
  (await resolveWith(REG(p2sh), REG(p2sh))).status === "unavailable");
check("a testnet target is silence on one side",
  singleOn(await resolveWith(REG(testnet), REG(A)), RADIANTCORE, EXPLORER));
check("a target with stray whitespace is silence on one side",
  singleOn(await resolveWith(REG(" " + A), REG(A)), RADIANTCORE, EXPLORER));
check("an empty object is silence", (await resolveWith({}, REG(A))).status === "single");
check("an error object is silence", (await resolveWith({ error: "x" }, REG(A))).status === "single");
check("resolved: false with an error is silence, not unregistered",
  singleOn(await resolveWith({ resolved: false, error: "x" }, REG(A)), RADIANTCORE, EXPLORER));
check("resolved: false alone on both is unavailable",
  (await resolveWith({ resolved: false }, { resolved: false })).status === "unavailable");
{
  const f = fakeFetch({ [EXPLORER]: REG(A), [RADIANTCORE]: REG(A) });
  await resolveName("ryan.rxd", { fetchImpl: f.fetchImpl });
  check("both lookups skip the HTTP cache",
    f.inits.length === 2 && f.inits.every((init) => init?.cache === "no-store"));
}
{
  const { target: _target, ...noTarget } = REG(A);
  check("no target and an empty zone is silence",
    (await resolveWith({ ...noTarget, zone: {} }, REG(A))).status === "single");
}
check("an HTML body is silence", (await resolveWith({ text: "<html>" }, REG(A))).status === "single");
{
  const r = await resolveWith(REG(A, { expires: "soon" }), REG(A));
  check("a non-numeric expires is ignored", r.status === "agreed" && r.expires === undefined);
}

{
  const f = fakeFetch({ [EXPLORER]: "hang", [RADIANTCORE]: "hang" });
  const pending = resolveName("ryan.rxd", { fetchImpl: f.fetchImpl, timeoutMs: 100 });
  check("both sources are asked before either answers",
    f.asked.length === 2 &&
      f.asked.includes("https://rxdexplorer.com/api/wave/resolve/ryan") &&
      f.asked.includes("https://radiantcore.org/api/wave/resolve/ryan"), f.asked.join(" "));
  const controller = new AbortController();
  const f2 = fakeFetch({ [EXPLORER]: "hang", [RADIANTCORE]: "hang" });
  const aborting = resolveName("ryan.rxd", { fetchImpl: f2.fetchImpl, signal: controller.signal, timeoutMs: 5000 });
  controller.abort();
  const rejected = await aborting.then(() => false, () => true);
  check("aborting the caller's signal rejects and aborts both requests",
    rejected && f2.aborted.length === 2, f2.aborted.join(" "));
  // Let the first pair run into their (short) timeout rather than leave timers.
  const done = await pending;
  check("two hung sources are unavailable after the timeout", done.status === "unavailable");
}

{
  const agreed = (address: string, answered = [EXPLORER, RADIANTCORE]): NameResolution =>
    ({ status: "agreed", address, inGrace: false, answered });
  const single: NameResolution = { status: "single", address: A, inGrace: false, answered: [EXPLORER], silent: [RADIANTCORE] };
  check("sameResolution: two agreed, one address", sameResolution(agreed(A), agreed(A)));
  check("sameResolution: agreed against single", !sameResolution(agreed(A), single));
  check("sameResolution: two agreed, different addresses", !sameResolution(agreed(A), agreed(B)));
  check("sameResolution: two notfound", sameResolution({ status: "notfound" }, { status: "notfound" }));
}

{
  const X = "a51f1f1699d69da555f759";
  const Y = "619b03f897a4430d320f5f";
  const long = "ab".repeat(32);
  const held = (owner: string) => REG(A, { owner });
  const agreedOwner = (r: NameResolution, owner: string | undefined) => r.status === "agreed" && r.owner === owner;
  check("owner: both report one holder", agreedOwner(await resolveWith(held(X), held(X)), X));
  check("owner: two holders are no holder", agreedOwner(await resolveWith(held(X), held(Y)), undefined));
  check("owner: one source without it is no holder", agreedOwner(await resolveWith(held(X), REG(A)), undefined));
  check("owner: upper case is no holder",
    agreedOwner(await resolveWith(held(X.toUpperCase()), held(X.toUpperCase())), undefined));
  check("owner: 64 hex is no holder", agreedOwner(await resolveWith(held(long), held(long)), undefined));
  const r = await resolveWith(held(X), 502);
  check("owner: a single never carries it", r.status === "single" && !("owner" in r));
  const agreed = (owner: string): NameResolution =>
    ({ status: "agreed", address: A, owner, inGrace: false, answered: [EXPLORER, RADIANTCORE] });
  check("sameResolution ignores the holder", sameResolution(agreed(X), agreed(Y)));
}

// ------------------------------------------------------- lookup preference -

{
  // The settings are read through storage.ts here, which outside an extension
  // is its in-memory copy. That copy cannot throw, so Android's two "storage
  // throws" checks have no counterpart.
  const stub = (value: string | null) => {
    storage.__resetForTests();
    if (value === null) return;
    for (const key of ["rxd.names.lookups", "rxd.names.showMine"]) storage.setItem(key, value);
  };
  stub(null);
  check("name lookups are on by default", loadNameLookups() === true);
  stub("0");
  check('name lookups are off when stored "0"', loadNameLookups() === false);
  stub("1");
  check('name lookups are on when stored "1"', loadNameLookups() === true);
  stub("garbage");
  check("name lookups are on for any other stored value", loadNameLookups() === true);

  stub(null);
  check("show my names: nothing stored is no choice", loadShowMyNames() === null);
  stub("0");
  check('show my names is off when stored "0"', loadShowMyNames() === false);
  stub("1");
  check('show my names is on when stored "1"', loadShowMyNames() === true);
  stub("garbage");
  check("show my names: any other stored value is no choice", loadShowMyNames() === null);
}

// --------------------------------------------------------- default operator -

{
  // No stored server lists.
  storage.__resetForTests();
  check("default operator: the first built-in server", isDefaultOperator("mainnet", "wss://rxdexplorer.com"));
  check("default operator: not another operator's server",
    !isDefaultOperator("mainnet", "wss://electrumx2.radiant4people.com:50022"));
  check("default operator: none on a network with no built-in server",
    !isDefaultOperator("testnet", "wss://rxdexplorer.com") && !isDefaultOperator("testnet", "wss://example.com"));
}

// ---------------------------------------------------------------- ownNames -

{
  const W1 = "1LAqH9fn6mSUCPCQ49Kx3SR4xq4ibLqxDH";
  const W2 = "1LifTaoDxuxbPcc6MTvsaBELzyBft7RA9Y";
  const X = A;
  const K = holderKey;
  const wallet = new Set([W1, W2]);

  check("holderKey: first vector", K(W1) === "a51f1f1699d69da555f759", K(W1));
  check("holderKey: second vector", K(W2) === "619b03f897a4430d320f5f", K(W2));
  check("holderKey: third vector", K(X) === "e6d19544ce3833fe2bcf0d", K(X));
  const throws = (address: string) => {
    try {
      holderKey(address);
      return false;
    } catch {
      return true;
    }
  };
  check('holderKey throws on "abc"', throws("abc"));
  check("holderKey throws on a P2SH address", throws(p2sh));

  const finderUrl = OWNED_URL;
  const lookupUrl = (host: string, label: string) => `https://${host}/api/wave/resolve/${label}`;
  /** One finder entry, shaped as the explorer answers. */
  const hit = (name: unknown, owner: string = W1, extra: Record<string, unknown> = {}) => ({
    name,
    owner,
    target: null,
    expires: null,
    status: "active",
    ...extra,
  });
  const found = (...names: unknown[]) => ({ names });
  /** A registered name as a lookup source reports it, held by `holder`. */
  const pays = (address: string, holder = W1, extra: Record<string, unknown> = {}) =>
    REG(address, { owner: K(holder), ...extra });
  /** The table entries for what each source says about one label. */
  const says = (label: string, explorer: Reply, radiantcore: Reply = explorer) => ({
    [lookupUrl(EXPLORER, label)]: explorer,
    [lookupUrl(RADIANTCORE, label)]: radiantcore,
  });
  const run = async (table: Record<string, Reply>, asked: string[] = [W1, W2], timeoutMs?: number) => {
    const f = fakeFetch(table);
    const result = await findOwnNames(asked, wallet, { fetchImpl: f.fetchImpl, timeoutMs });
    const lookups = f.asked.filter((url) => url.includes("/wave/resolve/"));
    const posts = f.asked.flatMap((url, i) =>
      url.includes("/wave/resolve/")
        ? []
        : [{
            url,
            method: f.inits[i]?.method,
            contentType: new Headers(f.inits[i]?.headers).get("content-type"),
            cache: f.inits[i]?.cache,
            redirect: f.inits[i]?.redirect,
            body: JSON.parse(String(f.inits[i]?.body)) as { addresses: string[] },
          }]);
    return { result, lookups, posts, ...f };
  };
  const show = (r: OwnNamesResult) => JSON.stringify(r);
  const nothing = (r: OwnNamesResult) => r.status === "ok" && r.names.length === 0;
  const unavailable = (r: OwnNamesResult) => r.status === "unavailable";
  const only = (r: OwnNamesResult, name: string, paysYou: boolean, address: string) =>
    r.status === "ok" && r.names.length === 1 && r.names[0].name === name &&
    r.names[0].paysYou === paysYou && r.names[0].address === address;

  {
    const { result } = await run({
      [finderUrl]: found(hit("ryan", W1, { target: X, expires: 1 })),
      ...says("ryan",
        pays(W1, W1, { expires: 1836648000, status: "grace" }),
        pays(W1, W1, { expires: 1836600000 })),
    });
    check("own: pays you, with expires and grace from the lookup",
      only(result, "ryan.rxd", true, W1) && result.status === "ok" && result.names[0].paysYou &&
        result.names[0].expires === 1836600000 && result.names[0].inGrace === true, show(result));
  }
  {
    const { result } = await run({ [finderUrl]: found(hit("shop")), ...says("shop", pays(X)) });
    check("own: held but pays elsewhere", only(result, "shop.rxd", false, X), show(result));
  }
  {
    const { result } = await run({ [finderUrl]: found(hit("ai")), ...says("ai", pays(W1)) });
    check("own: a two-character name is listed", only(result, "ai.rxd", true, W1), show(result));
  }
  {
    const { result } = await run({ [finderUrl]: found(hit("ryan")), ...says("ryan", pays(W2)) });
    check("own: held by one wallet address, pays another", only(result, "ryan.rxd", true, W2), show(result));
  }
  {
    const { result, lookups } = await run({ [finderUrl]: found(hit("ryan")), ...says("ryan", pays(W1, X)) });
    check("own: a holder that is someone else leaves it out", nothing(result) && lookups.length === 2, show(result));
  }
  {
    const { result } = await run({ [finderUrl]: found(hit("ryan")), ...says("ryan", pays(W1), pays(W1, X)) });
    check("own: two different holders leave it out", nothing(result), show(result));
  }
  {
    const { result } = await run({ [finderUrl]: found(hit("ryan")), ...says("ryan", REG(W1)) });
    check("own: no holder reported leaves it out", nothing(result), show(result));
  }
  {
    const { result, lookups } = await run({ [finderUrl]: found(hit("ryan")), ...says("ryan", pays(W1), pays(W2)) });
    check("own: a conflict leaves it out", nothing(result) && lookups.length === 2, show(result));
  }
  {
    const { result, lookups } = await run({ [finderUrl]: found(hit("ryan")), ...says("ryan", UNREG) });
    check("own: unregistered leaves it out", nothing(result) && lookups.length === 2, show(result));
  }
  {
    const { result } = await run({ [finderUrl]: found(hit("ryan")), ...says("ryan", pays(W1), 502) });
    check("own: a single source is unavailable", unavailable(result), show(result));
  }
  {
    const { result } = await run({
      [finderUrl]: found(hit("ryan"), hit("shop")),
      ...says("ryan", pays(W1)),
      ...says("shop", "throw"),
    });
    check("own: one name with both sources silent is unavailable", unavailable(result), show(result));
  }

  const downs: [string, Reply][] = [
    ["502", 502],
    ["429", 429],
    ["a failed status with a well formed body", { text: JSON.stringify(found()), status: 429 }],
    ["a hang", "hang"],
    ["a throw", "throw"],
    ["HTML", { text: "<html>" }],
    ["{}", {}],
    ["names that is no array", { names: "x" }],
    ["null", { text: "null" }],
  ];
  for (const [label, reply] of downs) {
    const { result, lookups } = await run({ [finderUrl]: reply }, [W1], 30);
    check(`own: finder answering ${label} is unavailable, nothing looked up`,
      unavailable(result) && lookups.length === 0, show(result));
  }
  {
    // 26 addresses: the first request is fine, the second is down.
    let calls = 0;
    const f = fakeFetch({ [finderUrl]: found() });
    const fetchImpl: typeof fetch = (input, init) =>
      ++calls === 2 ? Promise.resolve(new Response("{}", { status: 502 })) : f.fetchImpl(input, init);
    const result = await findOwnNames(Array.from({ length: OWNED_BATCH + 1 }, (_, i) => `addr-${i}`), wallet, { fetchImpl });
    check("own: one finder request of two failing is unavailable", unavailable(result), show(result));
  }
  {
    // The first request never answers, the second fails at once.
    let calls = 0;
    const f = fakeFetch({ [finderUrl]: "hang" });
    const fetchImpl: typeof fetch = (input, init) =>
      ++calls === 2 ? Promise.resolve(new Response("{}", { status: 502 })) : f.fetchImpl(input, init);
    const t0 = performance.now();
    const result = await findOwnNames(Array.from({ length: OWNED_BATCH + 1 }, (_, i) => `addr-${i}`), wallet, { fetchImpl });
    const ms = performance.now() - t0;
    check("own: a failed finder request does not wait for a hanging one, and aborts it",
      unavailable(result) && ms < 1000 && f.aborted.length === 1, `${f.aborted.length} ${ms.toFixed(0)} ms`);
  }
  {
    const controller = new AbortController();
    const f = fakeFetch({ [finderUrl]: "hang" });
    const pending = findOwnNames(Array.from({ length: OWNED_BATCH + 1 }, (_, i) => `addr-${i}`), wallet, {
      fetchImpl: f.fetchImpl,
      signal: controller.signal,
    }).then(() => "resolved", (e: unknown) => e);
    controller.abort("locked");
    check("own: the caller's abort still aborts every finder request and rejects",
      (await pending) === "locked" && f.aborted.length === 2, String(f.aborted.length));
  }

  {
    const { result } = await run({
      [finderUrl]: found(hit("ryan", W1, { status: "grace" })),
      ...says("ryan", pays(W1)),
    });
    check("own: a finder entry in grace is kept", only(result, "ryan.rxd", true, W1), show(result));
  }
  {
    // W2 comes after a full batch, so it is asked in the second request only, and the
    // answer to the first one claims it. The sources would confirm the name.
    const asked = [...Array.from({ length: OWNED_BATCH }, (_, i) => `addr-${i}`), W2];
    const f = fakeFetch({ [EXPLORER]: pays(W1, W2), [RADIANTCORE]: pays(W1, W2) });
    const fetchImpl: typeof fetch = (input, init) => {
      if (String(input) !== finderUrl) return f.fetchImpl(input, init);
      const first = !String(init?.body).includes(W2);
      return Promise.resolve(new Response(JSON.stringify(first ? found(hit("ryan", W2)) : found())));
    };
    const result = await findOwnNames(asked, wallet, { fetchImpl });
    check("own: an owner asked in another request is dropped with no lookup",
      nothing(result) && f.asked.length === 0, show(result) + " " + f.asked.length);
  }

  const dropped: [string, unknown][] = [
    ["an owner that was not asked", hit("ryan", X)],
    ["an expired status", hit("ryan", W1, { status: "expired" })],
    ["a superseded status", hit("ryan", W1, { status: "superseded" })],
    ["no status", hit("ryan", W1, { status: undefined })],
    ["name Ryan", hit("Ryan")],
    ["name ry_an", hit("ry_an")],
    ["a fullwidth r", hit("\uFF52yan")],
    ["name a.b", hit("a.b")],
    ["name ryan.rxd", hit("ryan.rxd")],
    ["a 64 character name", hit("a".repeat(64))],
    ["a double hyphen name", hit("my--name")],
    ["a number for a name", hit(5)],
    ["an entry that is null", null],
    ["an entry that is a string", "ryan"],
  ];
  for (const [label, entry] of dropped) {
    // The sources would confirm anything, so only the drop keeps it out.
    const { result, lookups } = await run(
      { [finderUrl]: found(entry), [EXPLORER]: pays(W1), [RADIANTCORE]: pays(W1) },
      [W1],
    );
    check(`own: ${label} is dropped with no lookup`, nothing(result) && lookups.length === 0,
      show(result) + " " + lookups.length);
  }
  for (const order of [[W1, W2], [W2, W1]]) {
    const { result, lookups } = await run({
      [finderUrl]: found(hit("ryan", order[0]), hit("ryan", order[1])),
      ...says("ryan", pays(W1)),
    });
    check(`own: the same name twice is one entry (${order[0] === W1 ? "holder first" : "holder second"})`,
      only(result, "ryan.rxd", true, W1) && lookups.length === 2, show(result) + " " + lookups.length);
  }
  {
    const many = found(...Array.from({ length: 1000 }, (_, i) => hit(`name${i}`)));
    const { result, lookups } = await run({ [finderUrl]: many, [EXPLORER]: pays(W1), [RADIANTCORE]: pays(W1) }, [W1]);
    check("own: 1,000 entries make exactly 20 lookups",
      OWNED_MAX_NAMES === 20 && lookups.length === 40 && result.status === "ok" && result.names.length === 20,
      String(lookups.length));
  }
  {
    const labels = Array.from({ length: 30 }, (_, i) => `name${String(i).padStart(2, "0")}`);
    const { lookups } = await run({
      [finderUrl]: found(...[...labels].reverse().map((l) => hit(l))),
      [EXPLORER]: pays(W1),
      [RADIANTCORE]: pays(W1),
    });
    const asked = [...new Set(lookups.map((url) => url.slice(url.lastIndexOf("/") + 1)))].sort();
    check("own: past the cap, the 20 alphabetically first are looked up",
      asked.join() === labels.slice(0, 20).join(), asked.join());
  }
  {
    const { result } = await run({
      [finderUrl]: found(hit("zed"), hit("abc"), hit("mid")),
      [EXPLORER]: pays(W1),
      [RADIANTCORE]: pays(W1),
    });
    check("own: sorted by name",
      result.status === "ok" && result.names.map((n) => n.name).join() === "abc.rxd,mid.rxd,zed.rxd", show(result));
  }
  {
    const { result, asked } = await run({}, []);
    check("own: nothing to ask makes no request", nothing(result) && asked.length === 0, show(result));
  }

  // What leaves the phone.
  const addresses = (n: number) => Array.from({ length: n }, (_, i) => `addr-${String(i).padStart(3, "0")}`);
  for (const [n, requests] of [[60, 3], [130, 4]]) {
    const given = addresses(n);
    const { posts } = await run({ [finderUrl]: found() }, given);
    const sent = posts.flatMap((p) => p.body.addresses);
    check(`own: ${n} addresses make ${requests} requests of at most 25`,
      OWNED_BATCH === 25 && OWNED_MAX_ADDRESSES === 100 && posts.length === requests &&
        posts.every((p) => p.body.addresses.length <= 25) &&
        sent.join() === given.slice(0, 100).join(),
      String(posts.length));
  }
  {
    const many = [W1, W2, ...addresses(28)];
    const { posts, asked, inits } = await run(
      { [finderUrl]: found(hit("ryan")), ...says("ryan", pays(W2)) },
      many,
    );
    check("own: the finder URL is the explorer's, verbatim", finderUrl === "https://rxdexplorer.com/api/wave/owned");
    check("own: every finder request is a plain POST to it",
      posts.length === 2 && posts.every((p) =>
        p.url === finderUrl && p.method === "POST" && p.cache === "no-store" && p.redirect === "error" &&
        (p.contentType === null || p.contentType.startsWith("text/plain")) &&
        Object.keys(p.body).join() === "addresses"));
    check("own: no URL holds an address", asked.every((url) => !many.some((a) => url.includes(a))));
    const toRadiantcore = asked.flatMap((url, i) =>
      new URL(url).hostname === RADIANTCORE
        ? [url + JSON.stringify([inits[i], [...new Headers(inits[i]?.headers)]])]
        : []);
    check("own: nothing sent to radiantcore.org holds an address",
      toRadiantcore.length === 1 && !toRadiantcore.some((sent) => many.some((a) => sent.includes(a))));
  }
  {
    const labels = ["one", "two", "three", "four", "five"];
    const f = fakeFetch({
      [finderUrl]: found(...labels.map((l) => hit(l))),
      [EXPLORER]: pays(W1),
      [RADIANTCORE]: pays(W1),
    });
    const open = new Map<string, number>();
    let most = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.includes("/wave/resolve/")) return f.fetchImpl(input, init);
      const label = url.slice(url.lastIndexOf("/") + 1);
      open.set(label, (open.get(label) ?? 0) + 1);
      most = Math.max(most, open.size);
      await new Promise((done) => setTimeout(done, 5));
      const left = open.get(label)! - 1;
      if (left) open.set(label, left);
      else open.delete(label);
      return f.fetchImpl(input, init);
    };
    const result = await findOwnNames([W1], wallet, { fetchImpl });
    check("own: two lookups in flight, never more",
      most === 2 && result.status === "ok" && result.names.length === 5, String(most));
  }

  // The caller's abort is the only rejection.
  const settled = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => e);
  const tick = () => new Promise((done) => setTimeout(done, 5));
  {
    const controller = new AbortController();
    const f = fakeFetch({ [finderUrl]: "hang" });
    const pending = settled(findOwnNames([W1], wallet, { fetchImpl: f.fetchImpl, signal: controller.signal }));
    await tick();
    const t0 = performance.now();
    controller.abort("locked");
    const result = await pending;
    // Well inside the 6 s timeout, which would abort the request in any case.
    const ms = performance.now() - t0;
    check("own: aborting during the finder request rejects and aborts it",
      result === "locked" && f.aborted.length === 1 && ms < 1000, `${f.aborted.length} ${ms.toFixed(0)} ms`);
  }
  {
    const controller = new AbortController();
    const f = fakeFetch({
      [finderUrl]: found(hit("one"), hit("two"), hit("three")),
      [EXPLORER]: "hang",
      [RADIANTCORE]: "hang",
    });
    // The finder shares the explorer's host: its own URL entry wins.
    const pending = settled(findOwnNames([W1], wallet, { fetchImpl: f.fetchImpl, signal: controller.signal }));
    await tick();
    controller.abort("locked");
    check("own: aborting during lookups rejects, aborts them and starts no more",
      (await pending) === "locked" && f.aborted.length === 4 && f.asked.length === 5,
      `${f.aborted.length} ${f.asked.length}`);
  }
  {
    const f = fakeFetch({ [finderUrl]: found() });
    const result = await settled(
      findOwnNames([W1], wallet, { fetchImpl: f.fetchImpl, signal: AbortSignal.abort("locked") }),
    );
    check("own: an already aborted signal makes no request", result === "locked" && f.asked.length === 0);
  }

  // checkIsDue
  {
    const MIN = 60_000;
    const at = 1_000_000_000;
    const good = { asked: "a,b", at, ok: true };
    const failed = { ...good, ok: false };
    check("due: with no last check", checkIsDue(undefined, "a,b", at));
    check("due: at once when other addresses are asked", checkIsDue(good, "a,b,c", at + 1));
    check("due: when the clock went back", checkIsDue(good, "a,b", at - 1) && checkIsDue(failed, "a,b", at - 1));
    check("due: not in the same instant", !checkIsDue(good, "a,b", at) && !checkIsDue(failed, "a,b", at));
    check("due: 10 minutes after a good check, not before",
      checkIsDue(good, "a,b", at + 10 * MIN) && !checkIsDue(good, "a,b", at + 10 * MIN - 1));
    check("due: 1 minute after a failed check, not before",
      checkIsDue(failed, "a,b", at + MIN) && !checkIsDue(failed, "a,b", at + MIN - 1));
  }

  // shownNames
  {
    const at = 1_800_000_000_000;
    const later = at + 30 * 60_000;
    const seconds = (ms: number) => ms / 1000;
    const paying = (expires?: number, inGrace = false): OwnName =>
      ({ name: "ryan.rxd", paysYou: true, address: W1, expires, inGrace });
    const elsewhere: OwnName = { name: "shop.rxd", paysYou: false, address: X };
    const same = (names: OwnName[], now: number, want = names) =>
      JSON.stringify(shownNames({ names, at }, now)) === JSON.stringify(want);
    const names = [paying(seconds(at) + 86_400), elsewhere];
    check("shown: 60 minutes after they were confirmed, not later",
      SHOWN_FOR_MS === 3_600_000 && same(names, at) && same(names, at + SHOWN_FOR_MS) && same(names, at + SHOWN_FOR_MS + 1, []));
    check("shown: a clock set back counts as fresh", same(names, at - 1) && same(names, at - 10 * SHOWN_FOR_MS));
    check("shown: expired since it was confirmed is in grace",
      same([paying(seconds(at) + 1), elsewhere], later, [paying(seconds(at) + 1, true), elsewhere]));
    check("shown: in grace from the moment it expires, not before",
      same([paying(seconds(later))], later, [paying(seconds(later), true)]) && same([paying(seconds(later))], later - 1));
    check("shown: already expired when confirmed is left as it is",
      same([paying(seconds(at))], later) && same([paying(seconds(at) - 5)], later));
    const end = at + SHOWN_FOR_MS + 1;
    const next = (names: OwnName[], now: number) => nextChange({ names, at }, now);
    const expiring = [paying(seconds(later)), paying(seconds(later) + 60), elsewhere];
    check("next change: the first expiry inside the 60 minutes, then the next, then the end",
      next(expiring, at) === later && next(expiring, later) === later + 60_000 && next(expiring, later + 60_000) === end);
    check("next change: an expiry years away, already past or unknown gives the end",
      next([paying(seconds(at) + 10 * 365 * 86_400), paying(seconds(at)), paying(), elsewhere], at) === end);
    check("next change: none once the names are too old", next(expiring, end) === null && next(expiring, end + 1) === null);
    check("next change: what is shown changes there, not before",
      same(names, end - 1) && same(names, end, []) && next(names, end - 1) === end);
    check("next change: a clock set back gives a time ahead, an hour at most",
      [1, 90 * 60_000, 400 * 86_400_000].every((back) => {
        const wait = next(expiring, at - back)! - (at - back);
        return wait > 0 && wait <= SHOWN_FOR_MS + 1;
      }));
    check("shown: no expiry, or confirmed in grace, is left as it is",
      same([paying()], later) && same([paying(seconds(at) + 1, true)], later) && same([paying(seconds(at) - 5, true)], later));
  }

  // addressesToAsk
  const entry = (address: string, index: number, used: boolean, change = 0) => ({
    key: { address, index } as DerivedKey,
    used,
    change,
  });
  const key = (address: string) => ({ address }) as DerivedKey;
  {
    const scan = { addresses: [entry("r0", 0, false), entry("c0", 0, false, 1)], nextReceive: key("r0") };
    check("ask: a wallet with no used address asks nextReceive alone",
      addressesToAsk(scan).join() === "r0", addressesToAsk(scan).join());
    const { posts, result } = await run({ [finderUrl]: found() }, addressesToAsk(scan));
    check("ask: and that is exactly one request", posts.length === 1 && nothing(result));
  }
  {
    // Change entries listed first, so the order comes from the chain, not the array.
    const scan = {
      addresses: [
        entry("c0", 0, true, 1), entry("c1", 1, false, 1),
        entry("r0", 0, true), entry("r1", 1, false), entry("r2", 2, true), entry("r3", 3, false),
      ],
      nextReceive: key("r1"),
    };
    check("ask: nextReceive, then used receive, then used change",
      addressesToAsk(scan).join() === "r1,r0,r2,c0", addressesToAsk(scan).join());
    const again = { ...scan, nextReceive: key("r2") };
    check("ask: no address twice", addressesToAsk(again).join() === "r2,r0,c0", addressesToAsk(again).join());
  }
  {
    const scan = {
      addresses: Array.from({ length: 150 }, (_, i) => entry(`r${i}`, i, true)),
      nextReceive: key("next"),
    };
    const list = addressesToAsk(scan);
    check("ask: at most 100", list.length === 100 && list[0] === "next" && list[99] === "r98", String(list.length));
  }
}

// ------------------------------------------------------------------- end ---

console.log(failures === 0 ? "\nALL NAME CHECKS PASSED" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
