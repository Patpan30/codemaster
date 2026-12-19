export const EXCALIDRAW_ASSET_DIR = "excalidraw-assets/";

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

type ExcalidrawModule = typeof import("@excalidraw/excalidraw");

let excalidraw: Promise<ExcalidrawModule> | null = null;

export function loadExcalidraw(): Promise<ExcalidrawModule> {
  if (excalidraw) return excalidraw;
  // Excalidraw fetches its fonts only from here (our patch drops its esm.sh fallback). The app
  // base, not the page, anchors it: web routes are paths and the page URL inside a test frame is
  // the runner's.
  window.EXCALIDRAW_ASSET_PATH = new URL(
    `${import.meta.env.BASE_URL}${EXCALIDRAW_ASSET_DIR}`,
    document.baseURI,
  ).href;
  const load = Promise.all([
    import("@excalidraw/excalidraw"),
    import("@excalidraw/excalidraw/index.css"),
  ]).then(([module]) => module);
  excalidraw = load;
  load.catch(() => {
    if (excalidraw === load) excalidraw = null;
  });
  return load;
}
