import { T } from "gt-react";

export function DrawingLoading() {
  return (
    <div
      role="status"
      className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground"
    >
      <T>Loading drawing…</T>
    </div>
  );
}
