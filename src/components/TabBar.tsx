import { Icon } from "./Icon";
import type { Tab } from "../lib/navStack";
import type { Screen } from "../types";

const TABS: [Tab, string][] = [
  ["home", "Home"],
  ["tokens", "Tokens"],
  ["activity", "Activity"],
  ["settings", "Settings"],
];

/** The place a screen belongs to, lit while it is open. */
function placeOf(screen: Screen): Screen {
  if (screen === "receive") return "home";
  return screen === "tokenDetail" ? "tokens" : screen;
}

/** The bottom bar. The Android build has Scan in its middle; a popup has no scanner. */
export default function TabBar({
  current,
  onTab,
}: {
  current: Screen;
  onTab: (tab: Tab) => void;
}) {
  const places = TABS.map(([tab, label]) => (
    <button
      key={tab}
      type="button"
      className="tab"
      data-tab={tab}
      aria-current={placeOf(current) === tab ? "page" : undefined}
      onClick={() => onTab(tab)}
    >
      <Icon name={tab} />
      {label}
    </button>
  ));
  return (
    <nav className="tabbar" aria-label="Main">
      {places}
    </nav>
  );
}
