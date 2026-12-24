import { useLayoutEffect, useRef } from "react";

/**
 * Android's Back button, for what lies over a screen: a sheet, the scanner, a
 * step. Each registers a layer while it is open, and the newest is asked first.
 * A press no layer uses goes one screen back (see App.tsx).
 */
type Layer = { handler: () => boolean };

let layers: Layer[] = [];

/** Register a layer. Its handler returns true when it used the press. Returns the remover. */
export function onBack(handler: () => boolean): () => void {
  const layer: Layer = { handler };
  layers = [...layers, layer];
  return () => {
    layers = layers.filter((l) => l !== layer);
  };
}

/** Offer a press to the layers. False when none used it. */
export function handleBack(): boolean {
  return [...layers].reverse().some((layer) => layer.handler());
}

/** A layer for as long as `active` holds, always asking the newest `handler`. */
export function useBack(active: boolean, handler: () => boolean): void {
  const latest = useRef(handler);
  latest.current = handler;
  // Before paint, so what is on screen already has its layer.
  useLayoutEffect(() => (active ? onBack(() => latest.current()) : undefined), [active]);
}
