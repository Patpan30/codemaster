import type { ExcalidrawImperativeAPI, NormalizedZoomValue } from "@excalidraw/excalidraw/types";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import { registerCommands } from "~/shortcuts/dispatcher";

import { parseExcalidrawScene } from "./excalidrawScene";
import ExcalidrawViewer from "./ExcalidrawViewer";
import { EXCALIDRAW_ASSET_DIR, loadExcalidraw } from "./loadExcalidraw";

// r2 sits far right of r1, so the drawing is wider than the 800px viewer and fits at 40%. a1 is
// an arrow written without points: Excalidraw's loader throws on it, so the viewer leaves it out.
const parsed = parseExcalidrawScene(
  JSON.stringify({
    type: "excalidraw",
    elements: [
      { id: "r1", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
      { id: "a1", type: "arrow", x: 300, y: 50, width: 100, height: 0 },
      {
        id: "r2",
        type: "rectangle",
        x: 1600,
        y: 0,
        width: 200,
        height: 100,
        boundElements: [{ id: "t1", type: "text" }],
      },
      {
        id: "t1",
        type: "text",
        x: 1675,
        y: 38,
        width: 50,
        height: 25,
        text: "Hello",
        originalText: "Hello",
        fontSize: 20,
        fontFamily: 5,
        containerId: "r2",
        textAlign: "center",
        verticalAlign: "middle",
      },
    ],
  }),
);
if (!parsed.ok) throw new Error(parsed.reason);
const SCENE = parsed.scene;
const FITTED_ZOOM = 0.4;

type ViewerProps = ComponentProps<typeof ExcalidrawViewer>;

async function renderViewer(props: Partial<ViewerProps> = {}) {
  const container = document.createElement("div");
  container.style.cssText = "display:flex;width:800px;height:500px";
  const handle: { api?: ExcalidrawImperativeAPI } = {};
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <ExcalidrawViewer
        scene={SCENE}
        theme="light"
        excalidrawAPI={(api) => {
          handle.api = api;
        }}
        {...props}
      />,
      { container },
    ),
  );
  // Loading Excalidraw and then its scene is the slow part; the fitted zoom shows both are done.
  await vi.waitFor(() => expect(handle.api?.getAppState().zoom.value).toBe(FITTED_ZOOM), {
    timeout: 10_000,
  });
  stack.move();
  return { screen, api: handle.api! };
}

const sceneX = (api: ExcalidrawImperativeAPI, id: string) =>
  api.getSceneElements().find((element) => element.id === id)?.x;

it("renders the drawing without network calls to other origins", async () => {
  const requested: string[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) requested.push(entry.name);
  });
  observer.observe({ type: "resource", buffered: true });
  using _observer = { [Symbol.dispose]: () => observer.disconnect() };
  using fetchSpy = vi.spyOn(window, "fetch");
  const { screen } = await renderViewer();
  await using _screen = screen;

  // Excalidraw paints the drawing on its static canvas, below the selection overlay.
  expect(
    screen.container.querySelector("[data-excalidraw-viewer] canvas.static")?.checkVisibility(),
  ).toBe(true);
  // Excalidraw fetches the label's hand-drawn font, which must come from the app's own copy.
  await vi.waitFor(() =>
    expect(
      [...document.fonts].some((font) => font.family === "Excalifont" && font.status === "loaded"),
    ).toBe(true),
  );
  await vi.waitFor(() =>
    expect(requested).toContainEqual(
      expect.stringContaining(`${location.origin}/${EXCALIDRAW_ASSET_DIR}fonts/Excalifont/`),
    ),
  );
  const fetched = fetchSpy.mock.calls.map(([input]) =>
    input instanceof Request ? input.url : String(input),
  );
  expect(
    [...requested, ...fetched].filter(
      (url) => new URL(url, location.href).origin !== location.origin,
    ),
  ).toEqual([]);
});

it("zoom buttons change the zoom and Fit restores it", async () => {
  const { screen, api } = await renderViewer();
  await using _screen = screen;
  await expect.element(screen.getByText(`${FITTED_ZOOM * 100}%`, { exact: true })).toBeVisible();

  await screen.getByRole("button", { name: "Zoom in" }).click();
  await vi.waitFor(() => expect(api.getAppState().zoom.value).toBeGreaterThan(FITTED_ZOOM));

  await screen.getByRole("button", { name: "Fit drawing" }).click();
  await vi.waitFor(() => expect(api.getAppState().zoom.value).toBe(FITTED_ZOOM));
});

it("selecting a shape offers a comment that reports its shapes", async () => {
  const onAddComment = vi.fn();
  const { screen, api } = await renderViewer({ onAddComment });
  await using _screen = screen;

  api.updateScene({ appState: { selectedElementIds: { r1: true } } });
  await screen.getByRole("textbox", { name: "Comment on 1 shape" }).fill("Make it red");
  await screen.getByRole("button", { name: "Add to chat" }).click();

  expect(onAddComment).toHaveBeenCalledExactlyOnceWith({
    shapes: [{ id: "r1", type: "rectangle", text: "" }],
    comment: "Make it red",
  });
  await expect.element(screen.getByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
  expect(api.getAppState().selectedElementIds).toEqual({});
});

it("keeps the comment box inside the canvas when the selection fills it", async () => {
  const { screen, api } = await renderViewer({ onAddComment: vi.fn() });
  await using _screen = screen;

  // At 10× r1 overflows every edge, so the box cannot sit beside it.
  const zoom = 10;
  const { width, height } = api.getAppState();
  api.updateScene({
    appState: {
      zoom: { value: zoom as NormalizedZoomValue },
      scrollX: width / 2 / zoom - 100,
      scrollY: height / 2 / zoom - 50,
      selectedElementIds: { r1: true },
    },
  });
  await expect.element(screen.getByRole("textbox", { name: "Comment on 1 shape" })).toBeVisible();

  const canvas = screen.container.querySelector(".excalidraw")!.getBoundingClientRect();
  const label = screen.getByText("Comment on 1 shape").element().getBoundingClientRect();
  const submit = screen.getByRole("button", { name: "Add to chat" }).element();
  expect(label.top).toBeGreaterThanOrEqual(canvas.top);
  expect(submit.getBoundingClientRect().bottom).toBeLessThanOrEqual(canvas.bottom);
});

it("keys on the drawing reach app shortcuts, Escape only clears the selection, and Space pans", async () => {
  const { screen, api } = await renderViewer();
  await using _screen = screen;
  const newChat = vi.fn();
  const appEscape = vi.fn();
  using _commands = {
    [Symbol.dispose]: registerCommands(
      { "chat.new": newChat },
      {
        keybindings: () => [
          {
            command: "chat.new",
            shortcut: {
              key: "k",
              metaKey: false,
              ctrlKey: false,
              shiftKey: false,
              altKey: false,
              modKey: false,
            },
          },
        ],
        onKeyDown: (event) => {
          if (event.key === "Escape") appEscape();
          return false;
        },
      },
    ),
  };
  api.updateScene({ appState: { selectedElementIds: { r1: true } } });
  await vi.waitFor(() => expect(api.getAppState().selectedElementIds).toEqual({ r1: true }));
  screen.container.querySelector<HTMLElement>(".excalidraw")!.focus();

  // K is also Excalidraw's laser pointer.
  await userEvent.keyboard("k");
  expect(newChat).toHaveBeenCalledOnce();
  expect(api.getAppState().activeTool.type).toBe("selection");

  // The chat's Escape would stop a running agent.
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(api.getAppState().selectedElementIds).toEqual({}));
  expect(appEscape).not.toHaveBeenCalled();

  // Holding Space readies a drag to pan, unless the chat takes it as text for the composer.
  const typed: string[] = [];
  const typeToComposer = (event: KeyboardEvent) => {
    if (!shouldTypeToFocusComposer(event)) return;
    event.preventDefault();
    event.stopPropagation();
    typed.push(event.key);
  };
  window.addEventListener("keydown", typeToComposer, true);
  using _typeToComposer = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", typeToComposer, true),
  };
  await userEvent.keyboard("[Space>]");
  expect(screen.container.querySelector<HTMLElement>("canvas.interactive")?.style.cursor).toBe(
    "grab",
  );
  await userEvent.keyboard("[/Space]a");
  expect(typed).toEqual(["a"]);
});

it("Escape on the comment box's buttons or the zoom buttons cancels it without reaching app shortcuts", async () => {
  const { screen, api } = await renderViewer({ onAddComment: vi.fn() });
  await using _screen = screen;
  const appEscape = vi.fn();
  using _commands = {
    [Symbol.dispose]: registerCommands(
      {},
      {
        onKeyDown: (event) => {
          if (event.key === "Escape") appEscape();
          return false;
        },
      },
    ),
  };
  api.updateScene({ appState: { selectedElementIds: { r1: true } } });
  const cancel = screen.getByRole("button", { name: "Cancel" });
  await expect.element(cancel).toBeVisible();
  (cancel.element() as HTMLButtonElement).focus();

  await userEvent.keyboard("{Escape}");
  expect(appEscape).not.toHaveBeenCalled();
  await expect.element(cancel).not.toBeInTheDocument();

  // The zoom buttons sit outside the canvas and the comment box.
  api.updateScene({ appState: { selectedElementIds: { r1: true } } });
  await expect.element(cancel).toBeVisible();
  await screen.getByRole("button", { name: "Zoom in" }).click();
  await userEvent.keyboard("{Escape}");
  expect(appEscape).not.toHaveBeenCalled();
  await expect.element(cancel).not.toBeInTheDocument();

  // With nothing selected, Escape is the app's.
  await userEvent.keyboard("{Escape}");
  expect(appEscape).toHaveBeenCalledOnce();
});

it("the viewer never changes the scene", async () => {
  const { mutateElement } = await loadExcalidraw();
  const { screen, api } = await renderViewer();
  await using _screen = screen;

  // A host update hands Excalidraw new element objects.
  api.updateScene({
    elements: api
      .getSceneElements()
      .map((element) => (element.id === "r1" ? { ...element, x: element.x + 100 } : element)),
  });
  expect(sceneX(api, "r1")).toBe(100);
  await vi.waitFor(() => expect(sceneX(api, "r1")).toBe(0));

  // A drag mutates the element in place.
  const r2 = api.getSceneElements().find((element) => element.id === "r2")!;
  mutateElement(r2, { x: r2.x + 100 });
  expect(sceneX(api, "r2")).toBe(1700);
  await vi.waitFor(() => expect(sceneX(api, "r2")).toBe(1600));

  // Excalidraw would open its text editor, its context menu and the rectangle tool; restoring
  // elements cannot undo those.
  const canvas = page.elementLocator(screen.container.querySelector("canvas.interactive")!);
  await canvas.dblClick();
  await canvas.click({ button: "right" });
  screen.container.querySelector<HTMLElement>(".excalidraw")!.focus();
  await userEvent.keyboard("r");
  const { editingTextElement, contextMenu, activeTool } = api.getAppState();
  expect([editingTextElement, contextMenu, activeTool.type]).toEqual([null, null, "selection"]);
  expect(api.getSceneElements()).toHaveLength(3);
});

it("without onAddComment no popover appears", async () => {
  const { screen, api } = await renderViewer();
  await using _screen = screen;

  api.updateScene({ appState: { selectedElementIds: { r1: true } } });
  await vi.waitFor(() => expect(api.getAppState().selectedElementIds).toEqual({ r1: true }));
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();

  // The selection was tracked all along: a handler is all the popover needed.
  await screen.rerender(<ExcalidrawViewer scene={SCENE} theme="light" onAddComment={vi.fn()} />);
  await expect.element(screen.getByRole("textbox", { name: "Comment on 1 shape" })).toBeVisible();
});
