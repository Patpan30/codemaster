import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { BinaryFiles } from "@excalidraw/excalidraw/types";

import type { DrawingScene } from "./excalidrawScene";
import type { loadExcalidraw } from "./loadExcalidraw";

type SceneChecks = Pick<
  Awaited<ReturnType<typeof loadExcalidraw>>,
  "restoreElements" | "getCommonBounds"
>;

interface SafeScene {
  readonly elements: ExcalidrawElement[];
  readonly appState: { readonly viewBackgroundColor?: string };
  readonly files: BinaryFiles;
}

// Drawings come from agents and files, so nothing in one may load content from elsewhere: an
// iframe element's HTML would run in a scripted frame; a linkless embeddable is a placeholder.
// Without an index Excalidraw numbers elements in list order, their stacking order, and its
// loader throws on a malformed index.
function toViewerElement(element: ExcalidrawElement): ExcalidrawElement {
  if (element.type !== "iframe") return { ...element, index: null };
  const { customData: _html, ...placeholder } = element;
  return { ...placeholder, type: "embeddable", link: null, index: null };
}

// Excalidraw's loader throws on some malformed elements, and then never shows the scene. It drops
// an element of a type it does not know, restores an empty text as deleted, and one without finite
// bounds breaks fitting the view.
function isLoadable(element: ExcalidrawElement, { restoreElements, getCommonBounds }: SceneChecks) {
  try {
    const restored = restoreElements([element], null, { repairBindings: true });
    return (
      restored.length > 0 &&
      restored.every((entry) => !entry.isDeleted && getCommonBounds([entry]).every(Number.isFinite))
    );
  } catch {
    return false;
  }
}

export function toViewerScene(scene: DrawingScene, excalidraw: SceneChecks): SafeScene {
  const background = scene.appState.viewBackgroundColor;
  const elements = (scene.elements as readonly ExcalidrawElement[])
    .map(toViewerElement)
    .filter((element) => isLoadable(element, excalidraw));
  // Each surface's error boundary then shows its invalid-drawing fallback, not a blank drawing.
  if (elements.length === 0 && scene.elements.length > 0) {
    throw new Error("The drawing has no element Excalidraw can show.");
  }
  return {
    elements,
    appState: typeof background === "string" ? { viewBackgroundColor: background } : {},
    // Excalidraw retries a file it cannot cache as an image every half second, forever.
    files: Object.fromEntries(
      Object.entries(scene.files).filter(([, file]) => file.mimeType.startsWith("image/")),
    ) as BinaryFiles,
  };
}

/** The viewer's scene for a picture, which would wrap each linked shape in a link. */
export function toImageScene(scene: DrawingScene, excalidraw: SceneChecks): SafeScene {
  const viewerScene = toViewerScene(scene, excalidraw);
  return {
    ...viewerScene,
    elements: viewerScene.elements.map((element) => ({ ...element, link: null })),
  };
}
