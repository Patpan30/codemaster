import { expect, it } from "vite-plus/test";

import { drawingText, registerDrawing } from "./drawingSceneRegistry";

it("reads back a registered drawing, and nothing for a key never registered", () => {
  registerDrawing("registry-a", '{"type":"excalidraw","elements":[]}');

  expect(drawingText("registry-a")).toBe('{"type":"excalidraw","elements":[]}');
  expect(drawingText("registry-b")).toBeUndefined();
});
