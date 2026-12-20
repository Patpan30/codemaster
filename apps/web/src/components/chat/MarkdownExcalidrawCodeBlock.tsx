import type { ScopedThreadRef } from "@t3tools/contracts";
import { serializeCodeBlockToMarkdown } from "@t3tools/shared/markdownClipboard";
import { T, useGT } from "gt-react";
import { CodeIcon, ShapesIcon } from "lucide-react";
import { Suspense, use, useDeferredValue, useEffect, useState, type ReactNode } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { registerDrawing } from "../drawing/drawingSceneRegistry";
import { drawingKey, type DrawingScene, parseExcalidrawScene } from "../drawing/excalidrawScene";
import { loadExcalidraw } from "../drawing/loadExcalidraw";
import { toImageScene } from "../drawing/safeScene";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { findRevealRef, MarkdownFindContext } from "./markdownFindContext";

const DRAWING_PICTURE_CACHE_MAX = 16;
// Pictures by drawing and theme. A block reads its picture again on every render, so one still
// exporting is never dropped: its block would ask again and wait on a new export.
const drawingPictures = new Map<string, { readonly picture: Promise<string>; settled: boolean }>();

async function exportPicture(scene: DrawingScene, theme: "light" | "dark") {
  const excalidraw = await loadExcalidraw();
  const { elements, appState, files } = toImageScene(scene, excalidraw);
  const svg = await excalidraw.exportToSvg({
    elements,
    files,
    appState: { ...appState, exportBackground: true, exportWithDarkMode: theme === "dark" },
  });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
}

function drawingPicture(key: string, scene: DrawingScene, theme: "light" | "dark") {
  const cacheKey = `${key}:${theme}`;
  const cached = drawingPictures.get(cacheKey);
  if (cached) return cached.picture;
  const entry = { picture: exportPicture(scene, theme), settled: false };
  const settle = () => {
    entry.settled = true;
  };
  entry.picture.then(settle, settle);
  drawingPictures.set(cacheKey, entry);
  for (const [staleKey, stale] of drawingPictures) {
    if (drawingPictures.size <= DRAWING_PICTURE_CACHE_MAX) break;
    if (stale.settled) drawingPictures.delete(staleKey);
  }
  return entry.picture;
}

export function MarkdownExcalidrawCodeBlock({
  code,
  fenceTitle,
  theme,
  isStreaming,
  threadRef,
  children,
}: {
  code: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  isStreaming: boolean;
  threadRef: ScopedThreadRef | undefined;
  children: ReactNode;
}) {
  const gt = useGT();
  const [showCode, setShowCode] = useState(false);
  const searching = use(MarkdownFindContext);
  const revealSource = () => setShowCode(true);
  const sourceRevealRef = findRevealRef(revealSource);
  const parsed = isStreaming ? null : parseExcalidrawScene(code);
  const drawing = parsed?.ok ? { key: drawingKey(code), scene: parsed.scene } : null;
  const key = drawing?.key;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a drawing tab reads the drawing from the registry, a store other components subscribe to
  useEffect(() => {
    if (key !== undefined) registerDrawing(key, code);
  }, [key, code]);
  const showDrawing = drawing !== null && !showCode;
  const toggleLabel = showCode ? gt`Show drawing` : gt`Show code`;
  const invalid = (
    <>
      {children}
      <div data-thread-find-ignore className="px-3 pb-2 text-xs text-muted-foreground select-none">
        <T>Not a valid drawing</T>
      </div>
    </>
  );
  return (
    <MarkdownCodeBlock
      code={code}
      language="excalidraw"
      fenceTitle={fenceTitle}
      theme={theme}
      isStreaming={isStreaming}
      canWrap={!showDrawing}
      diagram={showDrawing}
      viewToggle={
        drawing ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                onClick={() => setShowCode((value) => !value)}
                aria-label={toggleLabel}
              />
            }
            label={toggleLabel}
          >
            {showCode ? <ShapesIcon className="size-3" /> : <CodeIcon className="size-3" />}
          </SharedTooltipTrigger>
        ) : null
      }
    >
      {drawing && showDrawing ? (
        <RenderErrorBoundary resetKeys={[code, theme]} fallback={invalid}>
          <Suspense
            fallback={
              <pre data-thread-find-ignore>
                <code>{code}</code>
              </pre>
            }
          >
            <DrawingPreview
              code={code}
              drawingKey={drawing.key}
              scene={drawing.scene}
              theme={theme}
              threadRef={threadRef}
            />
          </Suspense>
          {searching ? (
            <pre ref={sourceRevealRef} hidden aria-hidden>
              {code}
            </pre>
          ) : null}
        </RenderErrorBoundary>
      ) : parsed?.ok === false ? (
        invalid
      ) : (
        children
      )}
    </MarkdownCodeBlock>
  );
}

function DrawingPreview(props: {
  code: string;
  drawingKey: string;
  scene: DrawingScene;
  theme: "light" | "dark";
  threadRef: ScopedThreadRef | undefined;
}) {
  const gt = useGT();
  const { threadRef } = props;
  // Keeps the current picture up while the other theme's exports, instead of the code.
  const theme = useDeferredValue(props.theme);
  const src = use(drawingPicture(props.drawingKey, props.scene, theme));
  const picture = (
    <img
      src={src}
      alt={gt({ context: "noun, a diagram drawn in a chat message" })`Drawing`}
      className="max-h-80 max-w-full rounded-md align-top"
    />
  );
  return (
    // Fades in as it arrives and copies as its fenced source, as a Mermaid diagram does.
    <div
      className="chat-markdown-mermaid text-center"
      data-markdown-mermaid=""
      data-markdown-copy={serializeCodeBlockToMarkdown(props.code, "excalidraw")}
    >
      {threadRef ? (
        <button
          type="button"
          aria-label={gt`Open drawing`}
          className="block w-full cursor-pointer rounded-md focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => useRightPanelStore.getState().openDrawing(threadRef, props.drawingKey)}
        >
          {picture}
        </button>
      ) : (
        picture
      )}
    </div>
  );
}
