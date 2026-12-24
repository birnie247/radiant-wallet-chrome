/**
 * The To field on a page of its own, for scripts/flow-check.mjs, which builds this
 * file and serves it in place of the app. No screen of the app can edit To while the
 * second look-up of a name runs, so that check asks the field here.
 */
import "../../src/polyfills"; // first, as in src/main.tsx
import { createRoot } from "react-dom/client";
import RecipientField, { useRecipient, type RecipientControl } from "../../src/components/RecipientField";

function Mount() {
  const control = useRecipient({ lookupsEnabled: true });
  // What a screen holds: the control of the render that is showing.
  (window as unknown as { __recipient: RecipientControl }).__recipient = control;
  return <RecipientField control={control} />;
}

createRoot(document.getElementById("root")!).render(<Mount />);
