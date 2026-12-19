import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";
import { msg, T, useMessages } from "gt-react";
import { lazy, Suspense } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { randomUUID } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";

import { parseExcalidrawScene } from "../drawing/excalidrawScene";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { FileSurfaceNotice } from "./fileSurfaceChrome";
import ReadOnlySourcePreview from "./ReadOnlySourcePreview";

const ExcalidrawViewer = lazy(() => import("../drawing/ExcalidrawViewer"));

export function ExcalidrawFilePreview(props: {
  readonly text: string;
  readonly relativePath: string;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly environmentId: EnvironmentId;
}) {
  const theme = useRenderedAppearance();
  const m = useMessages();
  const canComment =
    useServerConfigs().get(props.environmentId)?.environment.capabilities.drawingComments === true;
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
        <ExcalidrawViewer
          scene={drawing.scene}
          theme={theme}
          {...(canComment
            ? {
                onAddComment: ({ shapes, comment }) =>
                  useComposerDraftStore.getState().addDrawingComment(props.composerDraftTarget, {
                    id: randomUUID(),
                    source: { type: "file", path: props.relativePath },
                    title: fileBasename(props.relativePath),
                    comment,
                    shapes,
                  }),
              }
            : {})}
        />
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
