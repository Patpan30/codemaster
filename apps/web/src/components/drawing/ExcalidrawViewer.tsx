import type {
  ExcalidrawElement,
  OrderedExcalidrawElement,
} from "@excalidraw/excalidraw/element/types";
import type {
  AppState,
  ExcalidrawImperativeAPI,
  NormalizedZoomValue,
  UIOptions,
} from "@excalidraw/excalidraw/types";
import { useGT } from "gt-react";
import { MinusIcon, PlusIcon, ScanIcon } from "lucide-react";
import { use, useLayoutEffect, useRef, useState, type DragEvent, type SyntheticEvent } from "react";

import { FileSurfaceAction } from "~/components/files/fileSurfaceChrome";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { dispatchStoppedKeyDown } from "~/shortcuts/dispatcher";

import { DrawingCommentPopover } from "./DrawingCommentPopover";
import { drawingShapesForSelection, type DrawingScene, type DrawingShape } from "./excalidrawScene";
import { loadExcalidraw } from "./loadExcalidraw";
import { toViewerScene } from "./safeScene";
import "./excalidrawViewer.css";

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 30;
const ZOOM_STEP = 1.25;
// The popover's w-72, its height with an empty comment on a narrow screen, and the gap it keeps
// from the selection and the canvas edges.
const POPOVER_WIDTH = 288;
const POPOVER_HEIGHT = 160;
const POPOVER_GAP = 8;
const DRAG_EVENTS = ["pointermove", "pointerup", "pointercancel"] as const;

const UI_OPTIONS = {
  canvasActions: {
    changeViewBackgroundColor: false,
    clearCanvas: false,
    export: false,
    loadScene: false,
    saveAsImage: false,
    saveToActiveFile: false,
    toggleTheme: false,
  },
  tools: { image: false },
} satisfies Partial<UIOptions>;

interface ExcalidrawViewerProps {
  readonly scene: DrawingScene;
  readonly theme: "light" | "dark";
  readonly onAddComment?:
    | ((input: { shapes: DrawingShape[]; comment: string }) => void)
    | undefined;
  readonly excalidrawAPI?: ((api: ExcalidrawImperativeAPI) => void) | undefined;
}

interface PopoverAnchor {
  readonly left: number;
  /** Distance from the canvas top, or from its bottom when the popover sits above the selection. */
  readonly y: number;
  readonly above: boolean;
}

interface View {
  readonly zoom: number;
  readonly selection: AppState["selectedElementIds"];
  readonly anchor: PopoverAnchor | null;
}

const sameView = (a: View, b: View) =>
  a.zoom === b.zoom &&
  a.selection === b.selection &&
  a.anchor?.left === b.anchor?.left &&
  a.anchor?.y === b.anchor?.y &&
  a.anchor?.above === b.anchor?.above;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

function popoverAnchor(
  elements: readonly OrderedExcalidrawElement[],
  appState: AppState,
  getCommonBounds: (elements: readonly ExcalidrawElement[]) => readonly number[],
): PopoverAnchor | null {
  if (Object.keys(appState.selectedElementIds).length === 0) return null;
  const selected = elements.filter(
    (element) => appState.selectedElementIds[element.id] && !element.isDeleted,
  );
  if (selected.length === 0) return null;
  const [minX = 0, minY = 0, , maxY = 0] = getCommonBounds(selected);
  const { scrollX, scrollY, width, height } = appState;
  const zoom = appState.zoom.value;
  const top = (minY + scrollY) * zoom;
  const bottom = (maxY + scrollY) * zoom;
  const above = top + bottom > height;
  return {
    left: Math.round(
      clamp((minX + scrollX) * zoom, POPOVER_GAP, width - POPOVER_WIDTH - POPOVER_GAP),
    ),
    y: Math.round(
      clamp(
        above ? height - top + POPOVER_GAP : bottom + POPOVER_GAP,
        POPOVER_GAP,
        height - POPOVER_HEIGHT - POPOVER_GAP,
      ),
    ),
    above,
  };
}

/** A read-only Excalidraw canvas: select shapes, zoom and pan; edits snap back. */
export default function ExcalidrawViewer(props: ExcalidrawViewerProps) {
  // Excalidraw reads its scene once, so another drawing gets a fresh canvas.
  const [shown, setShown] = useState({ scene: props.scene, key: 0 });
  if (shown.scene !== props.scene) setShown({ scene: props.scene, key: shown.key + 1 });
  return <DrawingCanvas key={shown.key} {...props} />;
}

function DrawingCanvas(props: ExcalidrawViewerProps) {
  const excalidrawModule = use(loadExcalidraw());
  const { Excalidraw, CaptureUpdateAction, getCommonBounds, hashElementsVersion } =
    excalidrawModule;
  const gt = useGT();
  const [initialData] = useState(() => toViewerScene(props.scene, excalidrawModule));
  const api = useRef<ExcalidrawImperativeAPI | null>(null);
  // The elements as the scene loaded, and the ones Excalidraw holds now.
  const drawing = useRef<{
    readonly original: readonly ExcalidrawElement[];
    readonly shown: readonly ExcalidrawElement[];
    readonly hash: number;
  } | null>(null);
  const [view, setView] = useState<View>({ zoom: 1, selection: {}, anchor: null });
  const ownerWindow = useOwnerWindow();
  const releaseDrag = useRef<(() => void) | null>(null);
  const releaseSpace = useRef<(() => void) | null>(null);
  const shapes = drawingShapesForSelection(
    props.scene.elements,
    new Set(Object.keys(view.selection)),
  );

  const onChange = (elements: readonly OrderedExcalidrawElement[], appState: AppState) => {
    const excalidraw = api.current;
    if (!excalidraw) return;
    const current = drawing.current;
    if (!current) {
      drawing.current = {
        original: elements.map((element) => ({ ...element })),
        shown: elements,
        hash: hashElementsVersion(elements),
      };
      excalidraw.scrollToContent(undefined, { fitToContent: true, animate: false });
    } else if (elements !== current.shown || hashElementsVersion(elements) !== current.hash) {
      const live = new Set<ExcalidrawElement>(elements);
      // Untouched elements stay the same objects, so Excalidraw keeps their cached shapes.
      const restored = current.original.map((original, index) => {
        const element = current.shown[index];
        return element && live.has(element) && element.version === original.version
          ? element
          : { ...original };
      });
      excalidraw.updateScene({ elements: restored, captureUpdate: CaptureUpdateAction.NEVER });
      const shownNow = excalidraw.getSceneElementsIncludingDeleted();
      drawing.current = { ...current, shown: shownNow, hash: hashElementsVersion(shownNow) };
      return;
    }
    const next: View = {
      zoom: appState.zoom.value,
      selection: appState.selectedElementIds,
      anchor: popoverAnchor(elements, appState, getCommonBounds),
    };
    setView((previous) => (sameView(previous, next) ? previous : next));
  };

  const zoomBy = (factor: number) => {
    const excalidraw = api.current;
    if (!excalidraw) return;
    const { zoom, scrollX, scrollY, width, height } = excalidraw.getAppState();
    const next = clamp(zoom.value * factor, MIN_ZOOM, MAX_ZOOM);
    // Keeps the point at the middle of the canvas in place.
    excalidraw.updateScene({
      appState: {
        zoom: { value: next as NormalizedZoomValue },
        scrollX: scrollX + width / 2 / next - width / 2 / zoom.value,
        scrollY: scrollY + height / 2 / next - height / 2 / zoom.value,
      },
    });
  };
  const fit = () => api.current?.scrollToContent(undefined, { fitToContent: true, animate: false });
  const clearSelection = () =>
    api.current?.updateScene({ appState: { selectedElementIds: {}, selectedGroupIds: {} } });
  const stop = (event: SyntheticEvent) => event.stopPropagation();
  // A drop nothing takes is the browser's, which would open the file in place of the app.
  const refuseDrop = (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "none";
  };
  // Excalidraw follows a drag on this page's window, which a thread pop-out's pointer events never
  // reach. It ignores a move whose target is not an element, so they go to this page's root. It
  // never hears the pop-out's blur or a pointercancel, so those end the drag with a pointerup.
  const forwardDragFromPopout = (down: PointerEvent) => {
    if (ownerWindow === window || releaseDrag.current) return;
    let last = down;
    const end = (pointerUp: PointerEvent) => {
      releaseDrag.current = null;
      for (const type of DRAG_EVENTS) ownerWindow.removeEventListener(type, forward);
      ownerWindow.removeEventListener("blur", release);
      document.documentElement.dispatchEvent(new PointerEvent("pointerup", pointerUp));
    };
    const release = () => end(last);
    const forward = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return;
      if (event.type === "pointermove") {
        last = event;
        document.documentElement.dispatchEvent(new PointerEvent("pointermove", event));
      } else end(event.type === "pointerup" ? event : last);
    };
    for (const type of DRAG_EVENTS) ownerWindow.addEventListener(type, forward);
    ownerWindow.addEventListener("blur", release);
    releaseDrag.current = release;
  };
  // Excalidraw ends a Space-drag on this page's document, which a pop-out's keys never reach either.
  const holdSpaceInPopout = () => {
    if (ownerWindow === window || releaseSpace.current) return;
    const end = (keyUp: KeyboardEventInit) => {
      releaseSpace.current = null;
      ownerWindow.removeEventListener("keyup", forward, true);
      ownerWindow.removeEventListener("blur", release);
      document.dispatchEvent(new KeyboardEvent("keyup", keyUp));
    };
    const release = () => end({ key: " ", code: "Space" });
    const forward = (event: KeyboardEvent) => {
      if (event.key === " ") end(event);
    };
    ownerWindow.addEventListener("keyup", forward, true);
    ownerWindow.addEventListener("blur", release);
    releaseSpace.current = release;
  };
  // A layout cleanup runs before Excalidraw's own unmount removes the listeners these releases reach.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pop-out drag or Space hold must not outlive the canvas
  useLayoutEffect(
    () => () => {
      releaseDrag.current?.();
      releaseSpace.current?.();
    },
    [],
  );

  return (
    <div
      data-excalidraw-viewer
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      onKeyDown={(event) => {
        // The zoom buttons sit outside the canvas. While shapes are selected, Escape there clears
        // them too, as the chat's Escape would stop a running agent.
        const escape =
          event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229;
        if (!escape || Object.keys(view.selection).length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        clearSelection();
      }}
    >
      <div className="flex min-h-10 shrink-0 items-center justify-end gap-1 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground">
        <FileSurfaceAction
          label={gt`Zoom out`}
          disabled={view.zoom <= MIN_ZOOM}
          onPress={() => zoomBy(1 / ZOOM_STEP)}
        >
          <MinusIcon className="size-3.5" />
        </FileSurfaceAction>
        <span className="min-w-10 text-center tabular-nums">{Math.round(view.zoom * 100)}%</span>
        <FileSurfaceAction
          label={gt`Zoom in`}
          disabled={view.zoom >= MAX_ZOOM}
          onPress={() => zoomBy(ZOOM_STEP)}
        >
          <PlusIcon className="size-3.5" />
        </FileSurfaceAction>
        <FileSurfaceAction label={gt`Fit drawing`} onPress={fit}>
          <ScanIcon className="size-3.5" />
        </FileSurfaceAction>
      </div>
      <div className="relative isolate min-h-0 flex-1">
        {/* Excalidraw is an editor: keys, double-clicks, double-taps, its context menu and drops
            all edit or open editing UI. Selection, zoom and panning (Space-drag too) get through,
            and keys still reach the app's shortcuts. */}
        <div
          className="absolute inset-0"
          aria-keyshortcuts="Space"
          onPointerDownCapture={(event) => forwardDragFromPopout(event.nativeEvent)}
          onKeyDownCapture={(event) => {
            const space =
              event.key === " " &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey;
            if (space) {
              holdSpaceInPopout();
              return;
            }
            event.stopPropagation();
            // The chat's Escape would stop a running agent.
            if (event.key === "Escape") clearSelection();
            else dispatchStoppedKeyDown(event.nativeEvent);
          }}
          onDoubleClickCapture={stop}
          onTouchStartCapture={stop}
          onContextMenuCapture={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onDragOverCapture={refuseDrop}
          onDropCapture={refuseDrop}
        >
          <Excalidraw
            initialData={initialData}
            excalidrawAPI={(excalidraw) => {
              api.current = excalidraw;
              props.excalidrawAPI?.(excalidraw);
            }}
            onChange={onChange}
            theme={props.theme}
            UIOptions={UI_OPTIONS}
            aiEnabled={false}
            validateEmbeddable={false}
            onLinkOpen={(_element, event) => event.preventDefault()}
            onPaste={() => false}
          />
        </div>
        {props.onAddComment && shapes.length > 0 && view.anchor ? (
          <div
            className="absolute z-10 w-72 max-w-[calc(100%-1rem)]"
            style={
              view.anchor.above
                ? { left: view.anchor.left, bottom: view.anchor.y }
                : { left: view.anchor.left, top: view.anchor.y }
            }
          >
            <DrawingCommentPopover
              shapeCount={shapes.length}
              onSubmit={(comment) => {
                props.onAddComment?.({ shapes, comment });
                clearSelection();
              }}
              onCancel={clearSelection}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
