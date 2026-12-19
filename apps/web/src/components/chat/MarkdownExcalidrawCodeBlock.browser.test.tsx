import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated } from "../../hooks/useSettings";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import DrawingPanel from "../drawing/DrawingPanel";
import { registerDrawing } from "../drawing/drawingSceneRegistry";
import { drawingKey } from "../drawing/excalidrawScene";
import { MarkdownExcalidrawCodeBlock } from "./MarkdownExcalidrawCodeBlock";

// The label's hand-drawn font is inlined into the picture; Excalidraw would fetch it from esm.sh.
const DRAWING = JSON.stringify({
  type: "excalidraw",
  elements: [
    { id: "r1", type: "rectangle", x: 0, y: 0, width: 200, height: 100 },
    {
      id: "t1",
      type: "text",
      x: 75,
      y: 38,
      width: 50,
      height: 25,
      text: "Hello",
      originalText: "Hello",
      fontSize: 20,
      fontFamily: 5,
    },
  ],
});

const threadRefFor = (threadId: string) =>
  scopeThreadRef(EnvironmentId.make("env-drawing"), ThreadId.make(threadId));

function excalidrawBlock(code: string, isStreaming: boolean, threadId = "thread-block") {
  return (
    <MarkdownExcalidrawCodeBlock
      code={code}
      fenceTitle={null}
      theme="light"
      threadRef={threadRefFor(threadId)}
      isStreaming={isStreaming}
    >
      <pre>
        <code>{code}</code>
      </pre>
    </MarkdownExcalidrawCodeBlock>
  );
}

it("shows a streaming drawing as code, then as a picture that opens it in a tab", async () => {
  await ensureClientSettingsHydrated();
  const requested: string[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) requested.push(entry.name);
  });
  observer.observe({ type: "resource", buffered: true });
  using _observer = { [Symbol.dispose]: () => observer.disconnect() };
  using fetchSpy = vi.spyOn(window, "fetch");
  const partial = DRAWING.slice(0, 60);
  await using screen = await render(excalidrawBlock(partial, true), { router: false });

  await expect.element(screen.getByText(partial)).toBeVisible();
  await expect.element(screen.getByText("Not a valid drawing")).not.toBeInTheDocument();

  await screen.rerender(excalidrawBlock(DRAWING, false));
  const open = screen.getByRole("button", { name: "Open drawing" });
  await expect.element(open.getByRole("img"), { timeout: 10_000 }).toBeVisible();
  await open.click();
  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      threadRefFor("thread-block"),
    )?.id,
  ).toBe(`drawing:${drawingKey(DRAWING)}`);

  const fetched = fetchSpy.mock.calls.map(([input]) =>
    input instanceof Request ? input.url : String(input),
  );
  expect(
    [...requested, ...fetched].filter(
      (url) => new URL(url, location.href).origin !== location.origin,
    ),
  ).toEqual([]);
});

it("says when a finished block is not a drawing, and keeps its code", async () => {
  await ensureClientSettingsHydrated();
  const broken = DRAWING.slice(0, 60);
  await using screen = await render(excalidrawBlock(broken, false), { router: false });

  await expect.element(screen.getByText(broken)).toBeVisible();
  await expect.element(screen.getByText("Not a valid drawing")).toBeVisible();
});

it("a drawing tab says its drawing is gone and closes, or shows it once its message renders", async () => {
  const threadRef = threadRefFor("thread-panel");
  const text = JSON.stringify({
    type: "excalidraw",
    elements: [{ id: "r9", type: "rectangle", x: 0, y: 0, width: 100, height: 50 }],
  });
  const key = drawingKey(text);
  useRightPanelStore.getState().openDrawing(threadRef, key);
  const container = document.createElement("div");
  container.style.cssText = "display:flex;width:800px;height:500px";
  await using screen = await render(
    <DrawingPanel threadRef={threadRef} composerDraftTarget={threadRef} drawingKey={key} />,
    { container, router: false },
  );

  await expect.element(screen.getByText("This drawing is no longer available.")).toBeVisible();
  await screen.getByRole("button", { name: "Close tab" }).click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
  ).toEqual([]);

  registerDrawing(key, text);
  await expect
    .element(screen.getByRole("button", { name: "Fit drawing" }), { timeout: 10_000 })
    .toBeVisible();
});
