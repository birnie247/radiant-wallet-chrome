import type { Screen } from "../types";

/**
 * Where the app is and where Back goes: the screens open, Home first and the
 * one on screen last. In memory only.
 */

/** The places in the bottom bar. Scan is not one: it opens over the screen in front. */
export type Tab = "home" | "tokens" | "activity" | "settings";

/** A place in the bar starts over: Back from any of them goes Home. */
export function openTab(tab: Tab): Screen[] {
  return tab === "home" ? ["home"] : ["home", tab];
}

export function push(stack: Screen[], screen: Screen): Screen[] {
  return [...stack, screen];
}

/** One screen back, or null to leave the app. */
export function pop(stack: Screen[]): Screen[] | null {
  return stack.length > 1 ? stack.slice(0, -1) : null;
}

/** The bar stays out of the way of a payment. */
export function barVisible(screen: Screen): boolean {
  return screen !== "send" && screen !== "tokenSend";
}
