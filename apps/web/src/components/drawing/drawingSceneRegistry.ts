import { useSyncExternalStore } from "react";

// Drawings shown in chat messages, by `drawingKey`, so a drawing tab can show one without
// keeping it in the saved panel state.
const drawings = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function registerDrawing(key: string, text: string): void {
  if (drawings.get(key) === text) return;
  drawings.set(key, text);
  for (const listener of listeners) listener();
}

export function drawingText(key: string): string | undefined {
  return drawings.get(key);
}

export function useDrawingText(key: string): string | undefined {
  return useSyncExternalStore(subscribe, () => drawings.get(key));
}
