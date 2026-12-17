/**
 * Region-capture helpers for the reader: clip already-rendered PDF canvas
 * areas — a text-selection geometry (PDF-space rect) or a free drag box
 * (CSS pixels) — into PNG data URLs the host vision model can read. The page
 * canvas usually renders at devicePixelRatio on top of a CSS size that equals
 * the pdf.js viewport, so every clip converts from CSS pixels to canvas
 * pixels through `canvas.width / viewport.width`.
 *
 * Coordinates follow the same convention as selection-geometry: PDF-space
 * rects are [x0, y0, x1, y1] in a bottom-left-origin system and viewport y is
 * flipped to CSS (top-left), while drag-box rects are already CSS pixels.
 * @module dsh-reader/client/components/selection-capture
 */
/** The minimal pdf.js viewport shape used to map PDF space to CSS pixels. */
export interface ViewportShape {
    width: number;
    height: number;
    scale: number;
}
/** A rectangle in CSS (on-screen) pixels over a page canvas. */
export interface CssRect {
    x: number;
    y: number;
    width: number;
    height: number;
}
/** Capture one CSS-pixel region of a page canvas as a PNG data URL. */
export declare function captureCssRegion(canvas: HTMLCanvasElement, viewport: ViewportShape, css: CssRect): string | null;
/**
 * Capture one PDF-space rect (e.g. a selection geometry) of a page canvas as a
 * PNG data URL. PDF y is flipped to the CSS (top-left) system first.
 */
export declare function capturePdfRegion(canvas: HTMLCanvasElement, viewport: ViewportShape, pdfRect: [number, number, number, number]): string | null;
//# sourceMappingURL=selection-capture.d.ts.map