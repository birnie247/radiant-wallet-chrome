/** Display settings, kept with the extension's other settings and removed with the wallet. */

import { getItem, removeItem, setItem } from "./storage";

/** "system" follows the phone's setting. */
export type ThemeChoice = "system" | "dark" | "light";

/**
 * The setting is in extension storage, which cannot be read before the first
 * paint. public/startup.js reads a copy of it from the popup's own localStorage,
 * under the same key; applyTheme keeps that copy.
 */
export const THEME_KEY = "rxd.display.theme";
/** Holds while the phone is set to light. */
export const PHONE_IS_LIGHT = "(prefers-color-scheme: light)";
/** The ground of each theme: --bg in styles.css. */
const GROUND = { dark: "#000000", light: "#f4f7f8" };

export function loadTheme(): ThemeChoice {
  try {
    const stored = getItem(THEME_KEY);
    return stored === "dark" || stored === "light" ? stored : "system";
  } catch {
    return "system";
  }
}

export function saveTheme(choice: ThemeChoice): void {
  try {
    setItem(THEME_KEY, choice);
  } catch {
    /* ignore storage failure */
  }
}

export function resolveTheme(choice: ThemeChoice, systemPrefersLight: boolean): "dark" | "light" {
  if (choice !== "system") return choice;
  return systemPrefersLight ? "light" : "dark";
}

/** Put the choice on the page and its theme colour, and keep the copy startup.js reads. */
export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
  const theme = resolveTheme(choice, matchMedia(PHONE_IS_LIGHT).matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", GROUND[theme]);
  try {
    if (choice === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    /* no copy: the popup opens in the browser's own theme for a moment */
  }
}

const HIDE_BALANCE_KEY = "rxd.display.hideBalance";

/** Whether the balance and the amounts of past payments show as dots. Off by default. */
export function loadHideBalance(): boolean {
  try {
    return getItem(HIDE_BALANCE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveHideBalance(hidden: boolean): void {
  try {
    if (hidden) setItem(HIDE_BALANCE_KEY, "1");
    else removeItem(HIDE_BALANCE_KEY);
  } catch {
    /* ignore storage failure */
  }
}
