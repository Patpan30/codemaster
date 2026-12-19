import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { msg, T, useMessages } from "gt-react";
import { lazy, Suspense } from "react";

import { useRenderedAppearance } from "~/hooks/useTheme";

import { parseExcalidrawScene } from "../drawing/excalidrawScene";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { FileSurfaceNotice } from "./fileSurfaceChrome";
import ReadOnlySourcePreview from "./ReadOnlySourcePreview";

const ExcalidrawViewer = lazy(() => import("../drawing/ExcalidrawViewer"));

export function ExcalidrawFilePreview(props: {
  readonly text: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
}) {
  const theme = useRenderedAppearance();
  const m = useMessages();
  const drawing = parseExcalidrawScene(props.text);
  const source = (note: string) => (
    <>
      <FileSurfaceNotice>{note}</FileSurfaceNotice>
      <ReadOnlySourcePreview name={props.relativePath} text={props.text} />
    </>
  );
  const invalid = source(m(msg("This file is not a valid drawing. Showing its source.")));
  if (!drawing.ok) {
    return drawing.reason === "too-large"
      ? source(m(msg("This drawing is too large to show. Showing its source.")))
      : invalid;
  }
  return (
    <RenderErrorBoundary fallback={invalid} resetKeys={[props.text]}>
      <Suspense fallback={<DrawingLoading />}>
        <ExcalidrawViewer scene={drawing.scene} theme={theme} />
      </Suspense>
    </RenderErrorBoundary>
  );
}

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
