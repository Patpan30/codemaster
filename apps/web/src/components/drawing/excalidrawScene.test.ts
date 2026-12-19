import { describe, expect, it } from "vite-plus/test";

import {
  drawingKey,
  drawingShapesForSelection,
  EXCALIDRAW_MAX_BYTES,
  parseExcalidrawScene,
} from "./excalidrawScene";

describe("parseExcalidrawScene", () => {
  const box = { id: "box", type: "rectangle", x: 10, y: 20, width: 120, height: 60 };
  const note = { id: "note", type: "text", x: 10, y: 100, text: "Hi", containerId: null };

  it("reads an .excalidraw document, keeping its elements as written", () => {
    const drawing = {
      type: "excalidraw",
      version: 2,
      source: "https://excalidraw.com",
      elements: [box, note],
      appState: { viewBackgroundColor: "#fff" },
      files: {},
    };
    expect(parseExcalidrawScene(JSON.stringify(drawing))).toEqual({
      ok: true,
      scene: { elements: [box, note], appState: { viewBackgroundColor: "#fff" }, files: {} },
    });
  });

  it("reads a bare array of elements", () => {
    expect(parseExcalidrawScene(JSON.stringify([box]))).toEqual({
      ok: true,
      scene: { elements: [box], appState: {}, files: {} },
    });
  });

  it("rejects text that is too large, not JSON, or not a drawing", () => {
    expect(parseExcalidrawScene("x".repeat(EXCALIDRAW_MAX_BYTES + 1))).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(parseExcalidrawScene("{")).toEqual({ ok: false, reason: "invalid-json" });
    expect(parseExcalidrawScene('{"foo":1}')).toEqual({ ok: false, reason: "not-a-drawing" });
    expect(parseExcalidrawScene("[1,2]")).toEqual({ ok: false, reason: "not-a-drawing" });
  });

  it("rejects elements whose bindings or text have the wrong types", () => {
    const malformed = [
      { boundElements: "x" },
      { boundElements: [1] },
      { containerId: 5 },
      { text: 5 },
    ];
    expect(
      malformed.map((fields) => parseExcalidrawScene(JSON.stringify([{ ...box, ...fields }]))),
    ).toEqual(malformed.map(() => ({ ok: false, reason: "not-a-drawing" })));
  });

  it("drops deleted elements and files that are not data URLs", () => {
    const image = {
      id: "image",
      mimeType: "image/png",
      dataURL: "data:image/png;base64,iVBORw0KGgo=",
      created: 1,
    };
    const drawing = {
      type: "excalidraw",
      elements: [box, { ...note, isDeleted: true }],
      files: {
        image,
        remote: { id: "remote", mimeType: "image/png", dataURL: "https://example.com/cat.png" },
      },
    };
    expect(parseExcalidrawScene(JSON.stringify(drawing))).toEqual({
      ok: true,
      scene: { elements: [box], appState: {}, files: { image } },
    });
  });
});

describe("drawingShapesForSelection", () => {
  // Excalidraw binds a label when either side names the other, so each pair names one side.
  const elements = [
    {
      id: "box",
      type: "rectangle",
      boundElements: [
        { id: "box-label", type: "text" },
        { id: "link", type: "arrow" },
      ],
    },
    { id: "box-label", type: "text", text: "Authenti\ncation", originalText: "Authentication" },
    { id: "link", type: "arrow" },
    { id: "link-label", type: "text", containerId: "link", text: "calls" },
    { id: "plain-arrow", type: "arrow", boundElements: null },
    { id: "note", type: "text", containerId: null, text: "Ship it\nsoon" },
  ];
  const labelledBox = { id: "box", type: "rectangle", text: "Authentication" };

  it("names a labelled shape once, whether the shape, its label, or both are selected", () => {
    expect(drawingShapesForSelection(elements, new Set(["box"]))).toEqual([labelledBox]);
    expect(drawingShapesForSelection(elements, new Set(["box-label"]))).toEqual([labelledBox]);
    expect(drawingShapesForSelection(elements, new Set(["box", "box-label"]))).toEqual([
      labelledBox,
    ]);
    expect(drawingShapesForSelection(elements, new Set(["link-label"]))).toEqual([
      { id: "link", type: "arrow", text: "calls" },
    ]);
  });

  it("lists selected shapes in scene order and ignores ids not in the scene", () => {
    expect(
      drawingShapesForSelection(elements, new Set(["note", "missing", "plain-arrow", "box"])),
    ).toEqual([
      labelledBox,
      { id: "plain-arrow", type: "arrow", text: "" },
      { id: "note", type: "text", text: "Ship it soon" },
    ]);
  });

  it("describes a repeated id by its first element, which keeps the id in Excalidraw", () => {
    const repeated = [
      { id: "shape", type: "rectangle" },
      { id: "shape", type: "ellipse" },
    ];
    expect(drawingShapesForSelection(repeated, new Set(["shape"]))).toEqual([
      { id: "shape", type: "rectangle", text: "" },
    ]);
  });

  it("keeps the first 20 selected shapes in scene order", () => {
    const boxes = Array.from({ length: 25 }, (_, index) => ({
      id: `box-${index}`,
      type: "rectangle",
    }));
    const selected = new Set(boxes.map((shape) => shape.id).toReversed());
    expect(drawingShapesForSelection(boxes, selected).map((shape) => shape.id)).toEqual(
      boxes.slice(0, 20).map((shape) => shape.id),
    );
  });

  it("collapses whitespace and cuts text to 200 characters", () => {
    const texts = [
      { id: "long", type: "text", text: "a".repeat(250) },
      { id: "spaced", type: "text", text: "  first\n\n second\tline " },
    ];
    expect(drawingShapesForSelection(texts, new Set(["long", "spaced"]))).toEqual([
      { id: "long", type: "text", text: "a".repeat(200) },
      { id: "spaced", type: "text", text: "first second line" },
    ]);
  });
});

describe("drawingKey", () => {
  it("is the 8-digit hex FNV-1a hash of the text", () => {
    expect(drawingKey("abc")).toBe("1a47e90b");
    expect(drawingKey("abd")).not.toBe(drawingKey("abc"));
  });
});
