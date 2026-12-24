/**
 * Offline unit checks for the look: the contrast of the colours in both themes,
 * that every icon has a drawing, where Back goes, which state the line of light
 * is in, the theme, the setting that hides the balance, who was paid recently, and
 * whether a payment is new.
 *
 * Built with vite.ui-check.config.ts and run on node, the same way as
 * scripts/names-check.ts.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import css from "../src/styles.css?raw";
import { Icon, ICONS, type IconName } from "../src/components/Icon";
import { chainSentence } from "../src/components/ProofSheet";
import { arrivals } from "../src/lib/arrivals";
import { handleBack, onBack } from "../src/lib/back";
import { applyTheme, loadHideBalance, loadTheme, resolveTheme, saveHideBalance, saveTheme } from "../src/lib/display";
import type { HistoryEntry } from "../src/lib/history";
import { lineState, lineWords } from "../src/lib/lineState";
import { barVisible, openTab, pop, push } from "../src/lib/navStack";
import { recentRecipients } from "../src/lib/recent";
import * as storage from "../src/lib/storage";
import type { Nav } from "../src/types";

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  " + detail : ""}`);
  if (!ok) failures++;
}

// ------------------------------------------------------------- contrast ---

/** The custom properties set by the one block with this selector. */
function properties(selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  const block = css.slice(start, css.indexOf("}", start)).replace(/\/\*[\s\S]*?\*\//g, "");
  return new Map([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

const dark = properties(":root");
// The light theme sets only what differs from the dark one. It is written twice:
// for a phone set to light, and for Light chosen in Settings.
const lightPhone = properties(':root:not([data-theme="dark"])');
const lightChosen = properties(':root[data-theme="light"]');
check(
  "the light theme is the same whether the phone or the setting asks for it",
  lightPhone.size > 0 && JSON.stringify([...lightPhone]) === JSON.stringify([...lightChosen]),
);
const light = new Map([...dark, ...lightPhone]);

type Rgba = [r: number, g: number, b: number, alpha: number];

/** A #rrggbb, hsl(h, s%, l%) or hsla(h, s%, l%, a) colour with its channels from 0 to 1, or null. */
function rgba(colour = ""): Rgba | null {
  if (/^#[0-9a-f]{6}$/i.test(colour)) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16) / 255);
    return [r!, g!, b!, 1];
  }
  const parts = colour.match(/^hsla?\(([\d.]+), ([\d.]+)%, ([\d.]+)%(?:, ([\d.]+))?\)$/);
  if (!parts) return null;
  const [h, s, l] = [Number(parts[1]), Number(parts[2]) / 100, Number(parts[3]) / 100];
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4), Number(parts[4] ?? 1)];
}

/** `top` as it looks on the opaque `under`. */
function over(top: Rgba, under: Rgba): Rgba {
  const [r, g, b] = [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3]));
  return [r!, g!, b!, 1];
}

/** WCAG 2 relative luminance of an opaque colour. */
function luminance(colour: Rgba): number {
  const [r, g, b] = colour.slice(0, 3).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** `ground` is one colour, or tints on it, topmost first: "--tint over --bg". */
function expectContrast(text: string, ground: string, least: number) {
  for (const [theme, colours] of [["dark", dark], ["light", light]] as const) {
    const label = `${theme}: ${text} on ${ground} is at least ${least}:1`;
    const names = [text, ...ground.split(" over ")];
    const found = names.map((name) => rgba(colours.get(name)));
    const bad = names.find((_, i) => !found[i]);
    if (bad) {
      check(label, false, `${bad} is ${colours.get(bad) ?? "not defined"}, expected #rrggbb or hsl()`);
      continue;
    }
    const [ink, ...layers] = found as Rgba[];
    const [a, b] = [ink!, layers.reduceRight((under, tint) => over(tint, under))].map(luminance);
    const ratio = (Math.max(a!, b!) + 0.05) / (Math.min(a!, b!) + 0.05);
    check(label, ratio >= least, `${ratio.toFixed(2)}:1`);
  }
}

expectContrast("--text", "--bg", 4.5);
expectContrast("--text-body", "--bg", 4.5);
expectContrast("--text-dim", "--bg", 4.5);
expectContrast("--text-faint", "--bg", 4.5);
expectContrast("--money", "--bg", 4.5);
expectContrast("--link", "--bg", 4.5);
expectContrast("--accent-ink", "--accent", 4.5); // the text on a primary button
expectContrast("--accent-ink", "--accent-dark", 4.5); // the same button, pressed
expectContrast("--text", "--bg-elev", 4.5);
expectContrast("--text-body", "--bg-elev", 4.5);
expectContrast("--text-dim", "--bg-elev", 4.5);
expectContrast("--text-faint", "--bg-elev", 4.5);
expectContrast("--money", "--bg-elev", 4.5);
expectContrast("--link", "--bg-elev", 4.5);
// A badge on Activity, and "Testnet"; the badge on the Wallet page's card.
expectContrast("--warn", "--bg", 4.5);
expectContrast("--warn", "--bg-elev", 4.5);
// "Copied" on Receive; the "Sent" box and a badge; the same on a card or a sheet.
expectContrast("--success", "--bg", 4.5);
expectContrast("--success", "--success-08 over --bg", 4.5);
expectContrast("--success", "--success-08 over --bg-elev", 4.5);
// An error on a screen and in a sheet; a danger button on both, and in the danger zone.
expectContrast("--danger", "--bg", 4.5);
expectContrast("--danger", "--bg-elev", 4.5);
expectContrast("--danger", "--danger-07 over --bg", 4.5);
expectContrast("--danger", "--danger-07 over --bg-elev", 4.5);
expectContrast("--danger", "--danger-07 over --danger-05 over --bg", 4.5);

// The line of light has no text on it, so its colours only have to be there.
for (const name of ["--beam-a", "--beam-b", "--beam-off", "--warn-line"]) {
  check(`${name} is set in both themes`, dark.has(name) && light.get(name) !== dark.get(name));
}

// ---------------------------------------------------------------- icons ---

const NAMES =
  "home tokens scan activity settings send receive self back close next check shield warning info external " +
  "eye eye-off wallet network lock display bell name";
check("the icons are the ones the design names", Object.keys(ICONS).sort().join(" ") === NAMES.split(" ").sort().join(" "));

for (const name of Object.keys(ICONS) as IconName[]) {
  const svg = renderToStaticMarkup(createElement(Icon, { name }));
  check(`${name} has a drawing`, /<path d="M[^"]+"|<path d="m[^"]+"|<circle [^>]*r="[\d.]+"|<rect /.test(svg));
}

const plain = renderToStaticMarkup(createElement(Icon, { name: "home" }));
check("an icon without a label is hidden from screen readers", plain.includes('aria-hidden="true"') && !plain.includes("role="));
check("an icon is 24 px unless told otherwise", plain.includes('width="24"') && plain.includes('height="24"'));
const labelled = renderToStaticMarkup(createElement(Icon, { name: "home", size: 16, label: "Home" }));
check(
  "an icon with a label is an image with that name",
  labelled.includes('role="img"') && labelled.includes('aria-label="Home"') && !labelled.includes("aria-hidden"),
);
check("and takes the size it is given", labelled.includes('width="16"') && labelled.includes('height="16"'));

// ------------------------------------------------------------- the stack ---

/** Same value, compared as JSON. */
function eq(label: string, got: unknown, want: unknown) {
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)];
  check(label, g === w, g === w ? "" : `got ${g}, expected ${w}`);
}

eq("the Home tab is Home alone", openTab("home"), ["home"]);
for (const tab of ["tokens", "activity", "settings"] as const) {
  eq(`the ${tab} tab lies on Home`, openTab(tab), ["home", tab]);
}
const start = openTab("home");
eq("a screen opened goes on top", push(start, "receive"), ["home", "receive"]);
eq("and the stack it was opened from is unchanged", start, ["home"]);
eq("Back takes the top screen off", pop(["home", "tokens", "tokenDetail"]), ["home", "tokens"]);
eq("Back from a tab goes Home", pop(openTab("settings")), ["home"]);
eq("Back on Home leaves the app", pop(["home"]), null);
for (const screen of ["home", "tokens", "activity", "settings", "receive", "tokenDetail"] as const) {
  eq(`the bar shows on ${screen}`, barVisible(screen), true);
}
for (const screen of ["send", "tokenSend"] as const) eq(`the bar is hidden on ${screen}`, barVisible(screen), false);

// ----------------------------------------------------------- Back layers ---

let asked: string[] = [];
const layer = (name: string, uses: boolean) => () => {
  asked.push(name);
  return uses;
};
/** One press: whether a layer used it, and which layers were asked, in order. */
const press = () => {
  asked = [];
  return [handleBack(), asked.join()];
};

eq("with no layer the press is not used", press(), [false, ""]);
const removeSheet = onBack(layer("sheet", true));
eq("an open layer uses it", press(), [true, "sheet"]);
const removeBusy = onBack(layer("busy", true));
eq("the newest layer is asked first, and alone", press(), [true, "busy"]);
const removePassing = onBack(layer("passing", false));
eq("a layer that returns false passes the press on", press(), [true, "passing,busy"]);
removeBusy();
eq("a removed layer is not asked", press(), [true, "passing,sheet"]);
removeBusy();
eq("removing it twice removes nothing else", press(), [true, "passing,sheet"]);
removeSheet();
eq("when every layer passes, the press is not used", press(), [false, "passing"]);
removePassing();
eq("with every layer removed it is not used either", press(), [false, ""]);

const same = layer("same", true);
const removeFirst = onBack(same);
const removeSecond = onBack(same);
removeFirst();
eq("one handler registered twice is two layers", press(), [true, "same"]);
removeSecond();
const removeSelf = onBack(() => {
  removeSelf();
  return true;
});
eq("a layer may remove itself while it is asked", [press()[0], press()[0]], [true, false]);

// ----------------------------------------------------- the line of light ---

type Spv = Parameters<typeof lineState>[0]["spv"];
const chain = (ok: boolean): Spv => ({ ok, tip: 512340, checked: 20444, reason: ok ? "" : "the server is behind" });
const proofs = (proven: number, checked: number) => ({ proven, checked });
const VERIFIED = "Chain verified to block 512,340";
const CHECKING = "Checking the chain…";

for (const [label, spv, spvProofs, tipDrift, refreshError, kind, words] of [
  ["nothing checked yet", null, null, null, "", "checking", CHECKING],
  ["the chain passed, the proofs still run", chain(true), null, null, "", "checking", CHECKING],
  ["all proven", chain(true), proofs(14, 14), 0, "", "verified", VERIFIED],
  ["all proven, no server to compare with", chain(true), proofs(14, 14), null, "", "verified", VERIFIED],
  ["nothing to prove", chain(true), proofs(0, 0), 0, "", "verified", VERIFIED],
  ["a drift at the limit", chain(true), proofs(14, 14), 3, "", "verified", VERIFIED],
  ["the chain failed", chain(false), null, 0, "", "unverified", "Not verified"],
  ["the chain failed, with older proofs", chain(false), proofs(14, 14), 0, "", "unverified", "Not verified"],
  ["one proof failed", chain(true), proofs(13, 14), 0, "", "unverified", "Not verified"],
  ["the servers disagree", chain(true), proofs(14, 14), 9, "", "disagree", "Servers disagree"],
  ["the refresh failed", chain(true), proofs(14, 14), 0, "timeout", "stale", "Not refreshed"],
  ["every cause at once", chain(false), null, 9, "timeout", "unverified", "Not verified"],
  ["disagreement and a failed refresh", chain(true), proofs(14, 14), 9, "timeout", "disagree", "Servers disagree"],
  ["no result yet and the servers disagree: the notice does not wait for it", null, null, 9, "", "checking", CHECKING],
  // It must not claim to be checking then.
  ["no result yet and the refresh failed", null, null, null, "timeout", "stale", "Not refreshed"],
  ["the same, with a disagreement", null, null, 9, "timeout", "stale", "Not refreshed"],
] as [string, Spv, { checked: number; proven: number } | null, number | null, string, string, string][]) {
  const state = lineState({ spv, spvProofs, tipDrift, maxTipDrift: 3, refreshError, reloadMissed: false, historyMissing: false });
  eq(`the line, ${label}`, [state.kind === "off" ? state.cause : state.kind, lineWords(state)], [kind, words]);
}

const missed = { spv: chain(true), spvProofs: proofs(14, 14), maxTipDrift: 3, refreshError: "", reloadMissed: true, historyMissing: false };
eq("the line, a reload that checked nothing", lineWords(lineState({ ...missed, tipDrift: 0 })), "Not refreshed");
eq("the line, the same with no result yet", lineWords(lineState({ ...missed, spv: null, spvProofs: null, tipDrift: null })), "Not refreshed");
eq("the line, the same after a disagreement", lineWords(lineState({ ...missed, tipDrift: 9 })), "Servers disagree");
const unloaded = { ...missed, reloadMissed: false, historyMissing: true };
eq("the line, a history that never loaded", lineWords(lineState({ ...unloaded, tipDrift: 0 })), "Not refreshed");
eq("the line, the same with a failed proof", lineWords(lineState({ ...unloaded, spvProofs: proofs(13, 14), tipDrift: 0 })), "Not verified");
eq("the line, the same with a failed chain check", lineWords(lineState({ ...unloaded, spv: chain(false), spvProofs: null, tipDrift: 0 })), "Not verified");
eq("the line, the same with a disagreement", lineWords(lineState({ ...unloaded, tipDrift: 9 })), "Servers disagree");
eq("the line, a history that never loaded and no result yet", lineWords(lineState({ ...unloaded, spv: null, spvProofs: null, tipDrift: null })), "Not refreshed");

// ------------------------------------------ the sentence behind the line ---

const sentence = (over: object) => chainSentence({ spv: chain(true), spvProofs: proofs(13, 14), history: null, historyMissing: true, ...over } as unknown as Nav);
const REPORTED = "Your balance is what the server reports; it is not proven.";
eq(
  "a failed proof is named first, though the history is missing",
  sentence({}),
  `13 of 14 confirmed transactions proven. The chain itself is verified to block 512,340. ${REPORTED}`,
);
eq(
  "with no failed proof the missing history is what is said",
  sentence({ spvProofs: null }),
  `Chain verified to block 512,340 — your history could not be loaded, so no payment was checked. ${REPORTED}`,
);

// --------------------------------------------- the theme, hide the balance ---

for (const [choice, phoneIsLight, theme] of [
  ["system", true, "light"],
  ["system", false, "dark"],
  ["dark", true, "dark"],
  ["dark", false, "dark"],
  ["light", true, "light"],
  ["light", false, "light"],
] as const) {
  eq(`${choice} on a ${phoneIsLight ? "light" : "dark"} phone`, resolveTheme(choice, phoneIsLight), theme);
}

// Both settings are kept through storage.ts here, which outside an extension is
// its in-memory copy.
storage.__resetForTests();
/** Everything stored, as [key, value] pairs. */
const kept = () => storage.keysWithPrefix("").map((key) => [key, storage.getItem(key)]);
eq("the theme is the phone's until one is chosen", loadTheme(), "system");
for (const choice of ["dark", "light", "system"] as const) {
  saveTheme(choice);
  eq(`${choice} is stored, and read back`, [kept(), loadTheme()], [[["rxd.display.theme", choice]], choice]);
}
storage.setItem("rxd.display.theme", "sepia");
eq("an unknown theme is the phone's", loadTheme(), "system");
storage.__resetForTests();
eq("the balance shows until it is hidden", loadHideBalance(), false);
saveHideBalance(true);
eq("hiding it is stored as 1", kept(), [["rxd.display.hideBalance", "1"]]);
eq("and read back", loadHideBalance(), true);
saveHideBalance(false);
eq("showing it stores nothing", kept(), []);

// Extension only. storage.ts cannot be off, so Android's two "without storage"
// checks have no counterpart. What can be off is the page's own localStorage,
// where applyTheme keeps the copy that public/startup.js reads before the first paint.
const onPage = new Map<string, string>();
const copy = new Map<string, string>();
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: {
      setAttribute: (name: string, value: string) => void onPage.set(name, value),
      removeAttribute: (name: string) => void onPage.delete(name),
    },
    querySelector: () => null,
  },
});
Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false }) });
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    setItem: (key: string, value: string) => void copy.set(key, value),
    removeItem: (key: string) => void copy.delete(key),
  },
});
applyTheme("light");
eq("a chosen theme is put on the page, and copied for startup.js", [[...onPage], [...copy]], [[["data-theme", "light"]], [["rxd.display.theme", "light"]]]);
applyTheme("system");
eq("the phone's theme leaves neither", [[...onPage], [...copy]], [[], []]);
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  get: () => {
    throw new Error("storage is off");
  },
});
applyTheme("dark");
eq("without the page's storage the theme is still put on the page", [...onPage], [["data-theme", "dark"]]);

// ------------------------------------------------------ recent recipients ---

const paid = (txid: string, direction: HistoryEntry["direction"], paidTo?: string, verified = true): HistoryEntry => ({
  txid,
  height: 100,
  confirmations: 1,
  direction,
  net: direction === "received" ? 1n : -1n,
  bound: true,
  paidTo,
  verified,
});
const [A, B] = ["address A", "address B"];
eq("no history, no recent recipients", recentRecipients(null), []);
eq(
  "each address paid once, newest first",
  recentRecipients([paid("a", "sent", A), paid("b", "received"), paid("c", "sent", B), paid("d", "sent", A)]),
  [A, B],
);
const seven = Array.from({ length: 7 }, (_, i) => paid(String(i), "sent", `address ${i}`));
eq("the newest five of seven", recentRecipients(seven), [0, 1, 2, 3, 4].map((i) => `address ${i}`));
eq("a payment to no ordinary address adds none", recentRecipients([paid("e", "sent")]), []);
// A row not proven in a block is only the server's word, and it could name an address of its own.
const unchecked = { ...paid("f", "sent", "not checked"), verified: undefined };
eq(
  "only payments proven in a block are offered",
  recentRecipients([unchecked, paid("g", "sent", "proof failed", false), paid("h", "sent", A)]),
  [A],
);

// --------------------------------------------------------------- arrivals ---

const row = (txid: string, direction: HistoryEntry["direction"], more: Partial<HistoryEntry> = {}): HistoryEntry => ({
  ...paid(txid, direction),
  ...more,
});
/** Whether `next` arrives, what is seen afterwards, and the floor. `row` puts a payment in block 100. */
const landing = (ids: string[] | null, next: HistoryEntry[], floor = 100) => {
  const { arrived, seen } = arrivals(ids && { ids: new Set(ids), floor }, next);
  return [arrived, [...seen.ids].sort().join(), seen.floor];
};
const atUnlock = [row("a", "received"), row("b", "sent", { height: 90 })];
const pending = { height: 0, confirmations: 0 };
const later = { height: 101 };
eq("the first load after an unlock is only seen, its newest block the floor", landing(null, atUnlock), [false, "a,b", 100]);
eq("an empty first load has floor 0", landing(null, []), [false, "", 0]);
eq(
  "so has one with only pending rows",
  landing(null, [row("a", "received", pending), row("b", "sent", { height: -1, confirmations: 0 })]),
  [false, "a,b", 0],
);
eq("the first payment ever then arrives", landing([], [row("a", "received")], 0), [true, "a", 0]);
eq("the same list again brings nothing", landing(["a", "b"], atUnlock), [false, "a,b", 100]);
eq("a payment received in a later block arrives, and the floor stays", landing(["a", "b"], [row("c", "received", later), ...atUnlock]), [true, "a,b,c", 100]);
eq("a payment sent does not", landing(["a", "b"], [row("c", "sent", later), ...atUnlock]), [false, "a,b,c", 100]);
eq("nor one to this wallet itself", landing(["a", "b"], [row("c", "self", later), ...atUnlock]), [false, "a,b,c", 100]);
const waiting = arrivals({ ids: new Set(["a"]), floor: 100 }, [row("c", "received", pending)]);
check("a payment arrives before its first block", waiting.arrived);
check("also when what it spends is pending too", landing(["a"], [row("c", "received", { height: -1, confirmations: 0 })])[0] === true);
eq("and not again when it gets one", arrivals(waiting.seen, [row("c", "received", later)]).arrived, false);
const first = arrivals({ ids: new Set(["a"]), floor: 100 }, [row("c", "received", later)]);
const second = arrivals(first.seen, [row("d", "received", later), row("c", "received", later)]);
eq("two payments in one new block, seen a load apart, both arrive", [first.arrived, second.arrived], [true, true]);
// The list holds the newest 25: when a pending row is dropped, an older one slides in.
eq("an older payment that slides into the list does not, and is seen", landing(["a", "b"], [...atUnlock, row("z", "received", { height: 80 })]), [false, "a,b,z", 100]);
eq("nor one from the floor's own block", landing(["a", "b"], [...atUnlock, row("z", "received")]), [false, "a,b,z", 100]);
eq("a row that left the list is still seen", landing(["a", "b"], [row("b", "sent")]), [false, "a,b", 100]);
// Change looks like a payment received while the payment it was left from cannot be read.
const halfRead = row("c", "received", { ...later, bound: false });
eq("a new row that could not be read in full waits", landing(["a"], [halfRead]), [false, "a", 100]);
eq("at the first load it is seen like the rest", landing(null, [halfRead]), [false, "c", 101]);

// ------------------------------------------------------------------- end ---

console.log(failures === 0 ? "\nALL UI CHECKS PASSED" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
