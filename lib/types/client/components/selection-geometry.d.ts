/**
 * Selection geometry helpers for the PDF stage: turn one DOM selection range
 * into PDF-space quad points / rect, split it across pages (one geometry per
 * involved page, so a cross-page selection writes one annotation per page),
 * and recover each page's selected text slice. The core span-index math lives
 * in `geometryForSpanRange`, a pure function over measured span shapes, so it
 * is easy to unit test and to reuse from both the single-page stage and the
 * multi-page (continuous-scroll) stage.
 *
 * Coordinate conventions match the legacy stage: canvas/page rects are in CSS
 * pixels, viewport is the pdf.js viewport at the current scale, and PDF y is
 * flipped (PDF origin bottom-left) while DOM rects are top-left.
 * @module dsh-reader/client/components/selection-geometry
 */
/** The shape of one rendered text span that the geometry math needs. */
export interface SpanLike {
    getBoundingClientRect: () => DOMRect;
    textContent: string | null;
}
/** The minimal pdf.js viewport shape (PdfPage reports this via PageHandle). */
export interface ViewportLike {
    width: number;
    height: number;
    scale: number;
}
/** PDF-space geometry plus the page-local selected text slice. */
export interface GeometryResult {
    quadpoints: number[];
    rect: [number, number, number, number];
    /** Selected text of this page only (used as the annotation quote). */
    quote: string;
}
/** One page's slice of a (possibly multi-page) selection. */
export interface PageGeometry extends GeometryResult {
    page: number;
}
/**
 * Compute PDF-space quad points / rect plus the selected text from a span
 * index range. Pure function: takes measured span shapes instead of touching
 * the DOM, so tests can pass lightweight mocks. The math deliberately avoids
 * mapping span indices back onto textContent items — empty items shift that
 * mapping and made long selections overshoot on real PDFs.
 *
 * @param spans rendered spans of one text layer (in DOM order)
 * @param startIndex / startOffset / startLen selection start within the layer
 * @param endIndex / endOffset / endLen selection end within the layer
 * @param pageRect canvas/slot rect in CSS pixels (screen-space anchor)
 * @param viewport pdf.js viewport at the current scale
 */
export declare function geometryForSpanRange(spans: readonly SpanLike[], startIndex: number, startOffset: number, startLen: number, endIndex: number, endOffset: number, endLen: number, pageRect: {
    left: number;
    top: number;
}, viewport: ViewportLike): GeometryResult | null;
/** Find the nearest ancestor SPAN inside one text layer. */
export declare function closestSpan(node: Node, textLayer: HTMLElement): HTMLElement | null;
/** Page number of the nearest `data-page` ancestor, or null when none. */
export declare function pageIndexOf(node: Node): number | null;
/**
 * Compute the geometry of a range whose start AND end both live inside this
 * page's text layer (the single-page case). Returns null when the range does
 * not overlap this layer at all.
 */
export declare function rangeGeometryForLayer(range: Range, textLayer: HTMLElement, pageRect: {
    left: number;
    top: number;
}, viewport: ViewportLike): GeometryResult | null;
/** Find the page number the selection starts / ends on (or null). */
export declare function selectionPages(range: Range): {
    startPage: number | null;
    endPage: number | null;
};
/**
 * Split a (possibly cross-page) selection into one geometry per involved page.
 * Pages are resolved through their `data-page` ancestors; a middle page is
 * fully covered. Passing each page's own text layer narrows the intersection,
 * so pages with no local span overlap fall out naturally.
 */
export declare function splitSelection(range: Range, layerOf: (page: number) => HTMLElement | undefined, pageRectOf: (page: number) => {
    left: number;
    top: number;
}, viewportOf: (page: number) => ViewportLike): PageGeometry[];
/** Whether two rects are close enough to be the same selection. */
export declare function rectMatches(a: number[], b: number[]): boolean;
/**
 * Every case-insensitive occurrence of a keyword inside a root, as DOM ranges.
 * Matches are resolved per text node (pdf.js emits one span per word/cluster,
 * so the keyword naturally stays inside a single span on real PDFs); a keyword
 * spanning two spans is skipped. Used to visually locate a search hit after
 * jumping to its page.
 */
export declare function findTextMatches(root: Node, keyword: string): Range[];
//# sourceMappingURL=selection-geometry.d.ts.map