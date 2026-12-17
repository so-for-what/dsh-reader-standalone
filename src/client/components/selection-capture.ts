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
  width: number
  height: number
  scale: number
}

/** A rectangle in CSS (on-screen) pixels over a page canvas. */
export interface CssRect {
  x: number
  y: number
  width: number
  height: number
}

/** Extra padding (CSS px) around a captured region so glyphs at the edge survive. */
const EDGE_PADDING_CSS = 10

/** Clip one CSS-pixel rect out of a page canvas into a fresh canvas. */
function clipCssToCanvas(
  canvas: HTMLCanvasElement,
  viewport: ViewportShape,
  css: CssRect,
): HTMLCanvasElement | null {
  const dpr = canvas.width / Math.max(viewport.width, 1)
  const left = Math.max(0, Math.min(css.x, viewport.width - 1))
  const top = Math.max(0, Math.min(css.y, viewport.height - 1))
  const width = Math.max(0, Math.min(css.width, viewport.width - left))
  const height = Math.max(0, Math.min(css.height, viewport.height - top))
  if (width < 2 || height < 2) return null
  const sx = Math.floor(left * dpr)
  const sy = Math.floor(top * dpr)
  const srcW = Math.min(Math.ceil(width * dpr), canvas.width - sx)
  const srcH = Math.min(Math.ceil(height * dpr), canvas.height - sy)
  if (srcW < 1 || srcH < 1) return null
  const out = document.createElement('canvas')
  out.width = srcW
  out.height = srcH
  const ctx = out.getContext('2d')
  if (ctx === null) return null
  ctx.drawImage(canvas, sx, sy, srcW, srcH, 0, 0, srcW, srcH)
  return out
}

/** Capture one CSS-pixel region of a page canvas as a PNG data URL. */
export function captureCssRegion(
  canvas: HTMLCanvasElement,
  viewport: ViewportShape,
  css: CssRect,
): string | null {
  const padded: CssRect = {
    x: css.x - EDGE_PADDING_CSS,
    y: css.y - EDGE_PADDING_CSS,
    width: css.width + EDGE_PADDING_CSS * 2,
    height: css.height + EDGE_PADDING_CSS * 2,
  }
  const out = clipCssToCanvas(canvas, viewport, padded)
  return out === null ? null : out.toDataURL('image/png')
}

/**
 * Capture one PDF-space rect (e.g. a selection geometry) of a page canvas as a
 * PNG data URL. PDF y is flipped to the CSS (top-left) system first.
 */
export function capturePdfRegion(
  canvas: HTMLCanvasElement,
  viewport: ViewportShape,
  pdfRect: [number, number, number, number],
): string | null {
  const x = pdfRect[0] * viewport.scale
  const y = (viewport.height - pdfRect[3]) * viewport.scale
  const width = (pdfRect[2] - pdfRect[0]) * viewport.scale
  const height = (pdfRect[3] - pdfRect[1]) * viewport.scale
  if (width <= 0 || height <= 0) return null
  return captureCssRegion(canvas, viewport, { x, y, width, height })
}
