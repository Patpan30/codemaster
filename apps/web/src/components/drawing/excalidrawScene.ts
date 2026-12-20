import { COMPOSER_CONTEXT_DRAWING_SHAPES_MAX } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

export const EXCALIDRAW_MAX_BYTES = 5 * 1024 * 1024;
const DRAWING_SHAPE_TEXT_MAX_CHARS = 200;

export interface DrawingElement {
  readonly id: string;
  readonly type: string;
  readonly isDeleted?: boolean;
  readonly text?: string;
  readonly containerId?: string | null;
  readonly boundElements?: ReadonlyArray<{ id: string; type: string }> | null;
}

export interface DrawingScene {
  readonly elements: ReadonlyArray<DrawingElement>;
  readonly appState: Readonly<Record<string, unknown>>;
  readonly files: Readonly<Record<string, { id: string; mimeType: string; dataURL: string }>>;
}

export type ParsedDrawing =
  | { ok: true; scene: DrawingScene }
  | { ok: false; reason: "too-large" | "invalid-json" | "not-a-drawing" };

export interface DrawingShape {
  readonly id: string;
  readonly type: string;
  readonly text: string;
}

type DrawingFile = DrawingScene["files"][string];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasIdAndType(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.id === "string" && typeof value.type === "string";
}

// Checks only the fields read here; a malformed binding would also throw in Excalidraw's loader.
function isDrawingElement(value: unknown): value is DrawingElement {
  return (
    hasIdAndType(value) &&
    (value.isDeleted === undefined || typeof value.isDeleted === "boolean") &&
    (value.text === undefined || typeof value.text === "string") &&
    (value.originalText === undefined || typeof value.originalText === "string") &&
    (value.containerId == null || typeof value.containerId === "string") &&
    (value.boundElements == null ||
      (Array.isArray(value.boundElements) && value.boundElements.every(hasIdAndType)))
  );
}

// Excalidraw loads an image from any URL it is given, so only inline data URLs are kept.
function isDrawingFileEntry(entry: [string, unknown]): entry is [string, DrawingFile] {
  const file = entry[1];
  return (
    isRecord(file) &&
    typeof file.id === "string" &&
    typeof file.mimeType === "string" &&
    typeof file.dataURL === "string" &&
    file.dataURL.startsWith("data:")
  );
}

export function parseExcalidrawScene(text: string): ParsedDrawing {
  if (text.length > EXCALIDRAW_MAX_BYTES) return { ok: false, reason: "too-large" };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  const drawing: Record<string, unknown> = isRecord(data) && data.type === "excalidraw" ? data : {};
  const elements = Array.isArray(data) ? data : drawing.elements;
  if (!Array.isArray(elements) || !elements.every(isDrawingElement)) {
    return { ok: false, reason: "not-a-drawing" };
  }
  return {
    ok: true,
    scene: {
      elements: elements.filter((element) => !element.isDeleted),
      appState: isRecord(drawing.appState) ? drawing.appState : {},
      files: isRecord(drawing.files)
        ? Object.fromEntries(Object.entries(drawing.files).filter(isDrawingFileEntry))
        : {},
    },
  };
}

// Excalidraw wraps a label inside `text`, even mid-word; `originalText` keeps what was typed.
function shapeText(element: DrawingElement): string {
  const original = "originalText" in element ? element.originalText : undefined;
  const raw = typeof original === "string" && original !== "" ? original : element.text;
  const text = (raw ?? "").replace(/\s+/g, " ").trim();
  const end = splitsSurrogatePair(text, DRAWING_SHAPE_TEXT_MAX_CHARS)
    ? DRAWING_SHAPE_TEXT_MAX_CHARS - 1
    : DRAWING_SHAPE_TEXT_MAX_CHARS;
  return text.slice(0, end);
}

/** One entry per selected shape in scene order; a label and its shape are one entry. */
export function drawingShapesForSelection(
  elements: ReadonlyArray<DrawingElement>,
  selectedIds: ReadonlySet<string>,
): DrawingShape[] {
  if (selectedIds.size === 0) return [];
  // Excalidraw keeps an id for its first element and gives any later one a new id.
  const byId = new Map<string, DrawingElement>();
  for (const element of elements) {
    if (!element.isDeleted && !byId.has(element.id)) byId.set(element.id, element);
  }
  // Either side of a binding is enough, as when Excalidraw repairs a scene it loads.
  const labels = new Map<string, DrawingElement>();
  const containers = new Map<string, string>();
  const bind = (container: DrawingElement | undefined, label: DrawingElement | undefined) => {
    if (!container || label?.type !== "text") return;
    labels.set(container.id, label);
    containers.set(label.id, container.id);
  };
  for (const element of byId.values()) {
    if (element.type === "text" && element.containerId) {
      bind(byId.get(element.containerId), element);
    }
    for (const bound of element.boundElements ?? []) {
      if (bound.type === "text") bind(element, byId.get(bound.id));
    }
  }
  const picked = new Set<string>();
  for (const id of selectedIds) if (byId.has(id)) picked.add(containers.get(id) ?? id);
  const shapes: DrawingShape[] = [];
  for (const element of byId.values()) {
    if (shapes.length === COMPOSER_CONTEXT_DRAWING_SHAPES_MAX) break;
    if (!picked.has(element.id)) continue;
    const label = element.type === "text" ? element : labels.get(element.id);
    shapes.push({ id: element.id, type: element.type, text: label ? shapeText(label) : "" });
  }
  return shapes;
}

export function drawingKey(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
