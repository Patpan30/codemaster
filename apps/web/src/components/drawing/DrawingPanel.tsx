import type { ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";
import { ShapesIcon } from "lucide-react";
import { lazy, Suspense, type ReactNode } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useServerConfigs } from "~/state/entities";

import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia } from "../ui/empty";
import { DrawingLoading } from "./DrawingLoading";
import { useDrawingText } from "./drawingSceneRegistry";
import { type DrawingShape, parseExcalidrawScene } from "./excalidrawScene";

const ExcalidrawViewer = lazy(() => import("./ExcalidrawViewer"));

export default function DrawingPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly drawingKey: string;
}) {
  const text = useDrawingText(props.drawingKey);
  const theme = useRenderedAppearance();
  const canComment =
    useServerConfigs().get(props.threadRef.environmentId)?.environment.capabilities
      .drawingComments === true;
  // Drawings live in the messages that show them, so after a reload one waits for its message.
  if (text === undefined) {
    return (
      <DrawingNotice
        action={
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              useRightPanelStore
                .getState()
                .closeSurface(props.threadRef, `drawing:${props.drawingKey}`)
            }
          >
            <T>Close tab</T>
          </Button>
        }
      >
        <T>This drawing is no longer available.</T>
      </DrawingNotice>
    );
  }
  const invalid = (
    <DrawingNotice>
      <T>Not a valid drawing</T>
    </DrawingNotice>
  );
  const drawing = parseExcalidrawScene(text);
  if (!drawing.ok) return invalid;
  const addComment = (input: { shapes: DrawingShape[]; comment: string }) => {
    const store = useComposerDraftStore.getState();
    // The scene goes with the comment as a file, and the shared id ties the two together.
    const id = randomUUID();
    const file = new File([text], `drawing-${props.drawingKey}.excalidraw`, {
      type: "application/json",
    });
    store.addFiles(
      props.composerDraftTarget,
      [{ type: "file", id, name: file.name, mimeType: file.type, sizeBytes: file.size, file }],
      { allowDuplicates: true, appendReference: false },
    );
    store.addDrawingComment(props.composerDraftTarget, {
      id,
      source: { type: "chat" },
      // oxlint-disable-next-line t3code/no-untranslated-copy -- stored only; a chat drawing's chip shows its own translated title
      title: "Drawing",
      ...input,
    });
  };
  return (
    <RenderErrorBoundary fallback={invalid} resetKeys={[text]}>
      <Suspense fallback={<DrawingLoading />}>
        <ExcalidrawViewer
          scene={drawing.scene}
          theme={theme}
          {...(canComment ? { onAddComment: addComment } : {})}
        />
      </Suspense>
    </RenderErrorBoundary>
  );
}

function DrawingNotice(props: { readonly children: ReactNode; readonly action?: ReactNode }) {
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ShapesIcon />
        </EmptyMedia>
        <EmptyDescription>{props.children}</EmptyDescription>
      </EmptyHeader>
      {props.action ? <EmptyContent>{props.action}</EmptyContent> : null}
    </Empty>
  );
}
