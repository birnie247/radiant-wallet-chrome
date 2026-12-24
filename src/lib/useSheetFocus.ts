import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Keyboard focus for a sheet: into it when it opens, and back to the control that
 * opened it when it closes. Put the ref on the sheet, with tabIndex={-1}.
 */
export function useSheetFocus(open: boolean): RefObject<HTMLDivElement | null> {
  const sheet = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  // Before paint: a control that opening the sheet turned off loses its focus after it.
  useLayoutEffect(() => {
    if (!open) return;
    // In development StrictMode runs this twice, and by then the sheet has the focus.
    if (!sheet.current?.contains(document.activeElement)) opener.current = document.activeElement;
    sheet.current?.focus({ preventScroll: true });
  }, [open]);
  // After the page has changed: by then that control is on again. Not if another
  // sheet has the focus. An opener that is gone takes none.
  useEffect(() => {
    if (!open) return;
    return () => {
      if (document.activeElement !== document.body) return;
      if (opener.current instanceof HTMLElement) opener.current.focus({ preventScroll: true });
    };
  }, [open]);
  return sheet;
}
