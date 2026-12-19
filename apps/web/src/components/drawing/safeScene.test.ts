import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { expect, it } from "vite-plus/test";

import { parseExcalidrawScene } from "./excalidrawScene";
import { toImageScene, toViewerScene } from "./safeScene";

// Excalidraw only loads in a browser; this stands in for its loader throwing on a broken element.
const excalidraw: Parameters<typeof toViewerScene>[1] = {
  restoreElements: (elements) => {
    if (elements?.some((element) => element.id === "broken")) throw new Error("malformed");
    return [...(elements ?? [])] as OrderedExcalidrawElement[];
  },
  getCommonBounds: () => [0, 0, 1, 1],
};

const parsed = parseExcalidrawScene(
  JSON.stringify({
    type: "excalidraw",
    elements: [
      {
        id: "frame",
        type: "iframe",
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        link: null,
        customData: { generationData: { status: "done", html: "<script>alert(1)</script>" } },
      },
      {
        id: "linked",
        type: "rectangle",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        link: "https://a.test",
      },
      { id: "broken", type: "arrow", x: 0, y: 0, width: 10, height: 0 },
    ],
    files: {
      picture: { id: "picture", mimeType: "image/png", dataURL: "data:image/png;base64,AAAA" },
      document: { id: "document", mimeType: "application/pdf", dataURL: "data:application/pdf," },
    },
  }),
);
if (!parsed.ok) throw new Error(parsed.reason);
const SCENE = parsed.scene;

it("shows an iframe as an empty placeholder and leaves out what Excalidraw cannot load", () => {
  const scene = toViewerScene(SCENE, excalidraw);

  expect(scene.elements.map(({ id, type, link }) => ({ id, type, link }))).toEqual([
    { id: "frame", type: "embeddable", link: null },
    { id: "linked", type: "rectangle", link: "https://a.test" },
  ]);
  expect(scene.elements[0]).not.toHaveProperty("customData");
  expect(Object.keys(scene.files)).toEqual(["picture"]);
});

it("leaves no links in a drawing's picture", () => {
  expect(toImageScene(SCENE, excalidraw).elements.map(({ id, link }) => ({ id, link }))).toEqual([
    { id: "frame", link: null },
    { id: "linked", link: null },
  ]);
});
