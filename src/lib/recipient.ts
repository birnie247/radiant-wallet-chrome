import { parseRxd } from "./money";
import { checkAddress } from "./wallet";

/**
 * The one place that turns typed, pasted or scanned text into a recipient.
 * Pure: no network, no React. Names are only ever recognised by a ".rxd" ending.
 */
export type Recipient =
  | { kind: "address"; address: string; amount?: bigint } // amount in photons
  | { kind: "name"; name: string; amount?: bigint } // lowercased, ends ".rxd"
  | { kind: "invalid"; reason: string }; // a sentence for the user

const MAX_LENGTH = 512;
// The indexer's rule: 1 to 63 of a-z 0-9 and "-", no hyphen at either end, and
// no double hyphen unless the label starts with the Punycode prefix "xn--".
export const LABEL = /^(?!(?!xn--).*--)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const AMOUNT = /^\d+(\.\d{1,8})?$/;

const invalid = (reason: string): Recipient => ({ kind: "invalid", reason });

const OTHER_SCHEMES: Record<string, string> = {
  bitcoin: "That is a Bitcoin address. Lumen sends RXD only.",
  bitcoincash: "That is a Bitcoin Cash address. Lumen sends RXD only.",
  ethereum: "That is an Ethereum address. Lumen sends RXD only.",
  http: "That is a web link, not a Radiant address.",
  https: "That is a web link, not a Radiant address.",
};

/** An address or a name, with no payment-link parts. */
function parseTarget(target: string): Recipient {
  const lower = target.toLowerCase();
  if (lower.endsWith(".rxd")) {
    const label = lower.slice(0, -4);
    if (label.includes(".")) return invalid("Lumen doesn't support names inside names yet.");
    // Checked before lowercasing: toLowerCase turns some non-ASCII letters into
    // ASCII ones (the Kelvin sign, U+212A, into "k").
    if (/[^\x00-\x7f]/.test(target) || !LABEL.test(label)) {
      return invalid("That is not a valid .rxd name. Use 1 to 63 letters, digits or hyphens.");
    }
    return { kind: "name", name: lower };
  }
  if (/^bc1/i.test(target)) return invalid(OTHER_SCHEMES.bitcoin);
  if (/^0x[0-9a-f]{40}$/i.test(target)) return invalid(OTHER_SCHEMES.ethereum);
  // checkAddress trims, but the address we return must be exactly what it checked.
  if (target !== target.trim()) return invalid("That is not a valid Radiant address.");
  const result = checkAddress(target);
  return result.ok ? { kind: "address", address: target } : invalid(result.error);
}

function parseLink(rest: string): Recipient {
  const q = rest.indexOf("?");
  const target = q === -1 ? rest : rest.slice(0, q);
  if (!target || target.startsWith("//")) return invalid("That is not a valid Radiant payment link.");

  const params = new URLSearchParams(q === -1 ? "" : rest.slice(q + 1));
  for (const key of params.keys()) {
    if (key.startsWith("req-")) {
      return invalid("That payment link asks for something this wallet does not understand.");
    }
  }
  const amounts = params.getAll("amount");
  if (amounts.length > 1) return invalid("That payment link has more than one amount.");

  const recipient = parseTarget(target);
  if (recipient.kind === "invalid" || amounts.length === 0) return recipient;

  if (!AMOUNT.test(amounts[0])) return invalid("That payment link has an amount this wallet can't read.");
  try {
    return { ...recipient, amount: parseRxd(amounts[0]) };
  } catch {
    return invalid("That payment link has an amount this wallet can't read.");
  }
}

export function parseRecipient(text: string): Recipient {
  const value = text.trim();
  if (!value) return invalid("Enter an address or a .rxd name.");
  if (value.length > MAX_LENGTH) return invalid("That is too long to be an address or a name.");

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    const rest = value.slice(scheme[0].length);
    if (name === "radiant") return parseLink(rest);
    return invalid(OTHER_SCHEMES[name] ?? "That is not a Radiant address or payment link.");
  }
  return parseTarget(value);
}
