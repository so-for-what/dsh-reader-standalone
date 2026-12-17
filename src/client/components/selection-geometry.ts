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
  getBoundingClientRect: () => DOMRect
  textContent: string | null
}

/** The minimal pdf.js viewport shape (PdfPage reports this via PageHandle). */
export interface ViewportLike {
  width: number
  height: number
  scale: number
}

/** PDF-space geometry plus the page-local selected text slice. */
export interface GeometryResult {
  quadpoints: number[]
  rect: [number, number, number, number]
  /** Selected text of this page only (used as the annotation quote). */
  quote: string
}

/** One page's slice of a (possibly multi-page) selection. */
export interface PageGeometry extends GeometryResult {
  page: number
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
export function geometryForSpanRange(
  spans: readonly SpanLike[],
  startIndex: number,
  startOffset: number,
  startLen: number,
  endIndex: number,
  endOffset: number,
  endLen: number,
  pageRect: { left: number; top: number },
  viewport: ViewportLike,
): GeometryResult | null {
  if (startIndex < 0 || endIndex < startIndex || endIndex >= spans.length) return null
  const { scale, height: viewportHeight } = viewport

  const quadpoints: number[] = []
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let quote = ''

  const pushSlice = (span: SpanLike, fracStart: number, fracEnd: number): void => {
    const rect = span.getBoundingClientRect()
    const left = rect.left - pageRect.left
    const top = rect.top - pageRect.top
    const x0 = (left + rect.width * fracStart) / scale
    const x1 = (left + rect.width * fracEnd) / scale
    const y0 = (viewportHeight - top - rect.height) / scale
    const y1 = (viewportHeight - top) / scale
    quadpoints.push(x0, y1, x1, y1, x1, y0, x0, y0)
    minX = Math.min(minX, x0)
    minY = Math.min(minY, y0)
    maxX = Math.max(maxX, x1)
    maxY = Math.max(maxY, y1)
  }

  for (let index = startIndex; index <= endIndex; index += 1) {
    const span = spans[index]
    if (span === undefined) continue
    const length = span.textContent?.length ?? 0
    let fracStart = 0
    let fracEnd = 1
    if (index === startIndex && index === endIndex) {
      fracStart = startOffset / (startLen || 1)
      fracEnd = endOffset / (endLen || 1)
    } else if (index === startIndex) {
      fracStart = startOffset / (startLen || 1)
      // keep fracEnd = 1
    } else if (index === endIndex) {
      fracEnd = endOffset / (endLen || 1)
      // keep fracStart = 0
    }
    if (fracStart < fracEnd) pushSlice(span, fracStart, fracEnd)

    // Recover this page's selected text by character offset. pdf.js lays the
    // spans out absolutely with no inter-span text, so pieces are joined with
    // a space and whitespace runs are collapsed (Chinese gets extra spaces,
    // but English words stay readable — matching the browser's own text).
    if (length > 0) {
      let from = 0
      let to = length
      if (index === startIndex) from = Math.min(Math.max(startOffset, 0), length)
      if (index === endIndex) to = Math.min(Math.max(endOffset, 0), length)
      if (from < to) {
        const piece = (span.textContent ?? '').slice(from, to)
        if (piece.trim() !== '') quote += ` ${piece}`
      }
    }
  }

  if (quadpoints.length === 0) return null
  return {
    quadpoints,
    rect: [minX, minY, maxX, maxY],
    quote: quote.replace(/\s+/g, ' ').trim(),
  }
}

/** Find the nearest ancestor SPAN inside one text layer. */
export function closestSpan(node: Node, textLayer: HTMLElement): HTMLElement | null {
  let el: Node | null = node
  while (el !== null && el !== textLayer) {
    if (el instanceof HTMLElement && el.tagName === 'SPAN') return el
    el = el.parentNode
  }
  return null
}

/** Page number of the nearest `data-page` ancestor, or null when none. */
export function pageIndexOf(node: Node): number | null {
  let el: Element | null = node instanceof Element ? node : (node.parentElement ?? null)
  while (el !== null) {
    const raw = el.getAttribute('data-page')
    if (raw !== null) {
      const value = Number(raw)
      if (Number.isInteger(value) && value > 0) return value
    }
    el = el.parentElement
  }
  return null
}

/**
 * Compute the geometry of a range whose start AND end both live inside this
 * page's text layer (the single-page case). Returns null when the range does
 * not overlap this layer at all.
 */
export function rangeGeometryForLayer(
  range: Range,
  textLayer: HTMLElement,
  pageRect: { left: number; top: number },
  viewport: ViewportLike,
): GeometryResult | null {
  return pageRangeGeometry(range, textLayer, pageRect, viewport, true, true)
}

/**
 * Geometry of a range intersected with ONE page's layer. The page is the
 * selection start when `atStart` (range.startContainer pins the offsets),
 * the selection end when `atEnd`, and fully covered otherwise (a middle page
 * of a cross-page selection selects its whole layer).
 */
function pageRangeGeometry(
  range: Range,
  textLayer: HTMLElement,
  pageRect: { left: number; top: number },
  viewport: ViewportLike,
  atStart: boolean,
  atEnd: boolean,
): GeometryResult | null {
  const spans = Array.from(textLayer.querySelectorAll('span'))
  if (spans.length === 0) return null

  let startIndex = 0
  let startOffset = 0
  let startLen = spans[0]?.textContent?.length ?? 1
  if (atStart) {
    const startSpan = closestSpan(range.startContainer, textLayer)
    if (startSpan === null) return null
    startIndex = spans.indexOf(startSpan)
    if (startIndex === -1) return null
    startOffset = range.startContainer.nodeType === Node.TEXT_NODE ? range.startOffset : 0
    startLen = startSpan.textContent?.length ?? 1
  }

  let endIndex = spans.length - 1
  let endOffset = spans[endIndex]?.textContent?.length ?? 0
  let endLen = spans[endIndex]?.textContent?.length ?? 1
  if (atEnd) {
    const endSpan = closestSpan(range.endContainer, textLayer)
    if (endSpan === null) return null
    endIndex = spans.indexOf(endSpan)
    if (endIndex === -1) return null
    endOffset = range.endContainer.nodeType === Node.TEXT_NODE ? range.endOffset : (endSpan.textContent?.length ?? 0)
    endLen = endSpan.textContent?.length ?? 1
  }

  if (endIndex < startIndex) return null
  return geometryForSpanRange(
    spans as SpanLike[],
    startIndex, startOffset, startLen,
    endIndex, endOffset, endLen,
    pageRect, viewport,
  )
}

/** Find the page number the selection starts / ends on (or null). */
export function selectionPages(range: Range): { startPage: number | null; endPage: number | null } {
  return { startPage: pageIndexOf(range.startContainer), endPage: pageIndexOf(range.endContainer) }
}

/**
 * Split a (possibly cross-page) selection into one geometry per involved page.
 * Pages are resolved through their `data-page` ancestors; a middle page is
 * fully covered. Passing each page's own text layer narrows the intersection,
 * so pages with no local span overlap fall out naturally.
 */
export function splitSelection(
  range: Range,
  layerOf: (page: number) => HTMLElement | undefined,
  pageRectOf: (page: number) => { left: number; top: number },
  viewportOf: (page: number) => ViewportLike,
): PageGeometry[] {
  const { startPage, endPage } = selectionPages(range)
  if (startPage === null || endPage === null) return []
  const from = Math.min(startPage, endPage)
  const to = Math.max(startPage, endPage)

  const geometries: PageGeometry[] = []
  for (let page = from; page <= to; page += 1) {
    const layer = layerOf(page)
    if (layer === undefined) continue
    const result = pageRangeGeometry(range, layer, pageRectOf(page), viewportOf(page), page === startPage, page === endPage)
    if (result !== null) geometries.push({ page, ...result })
  }
  return geometries
}

/** Whether two rects are close enough to be the same selection. */
export function rectMatches(a: number[], b: number[]): boolean {
  return Math.abs(a[0] - b[0]) < 2 && Math.abs(a[1] - b[1]) < 2 && Math.abs(a[2] - b[2]) < 2 && Math.abs(a[3] - b[3]) < 2
}

/**
 * Every case-insensitive occurrence of a keyword inside a root, as DOM ranges.
 * Matches are resolved per text node (pdf.js emits one span per word/cluster,
 * so the keyword naturally stays inside a single span on real PDFs); a keyword
 * spanning two spans is skipped. Used to visually locate a search hit after
 * jumping to its page.
 */
export function findTextMatches(root: Node, keyword: string): Range[] {
  const needle = keyword.toLowerCase()
  if (needle === '') return []
  const out: Range[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node: Node | null = walker.nextNode()
  while (node !== null) {
    const text = node.nodeValue ?? ''
    const lower = text.toLowerCase()
    let index = lower.indexOf(needle)
    while (index >= 0) {
      const range = document.createRange()
      range.setStart(node, index)
      range.setEnd(node, index + keyword.length)
      out.push(range)
      index = lower.indexOf(needle, index + keyword.length)
    }
    node = walker.nextNode()
  }
  return out
}
