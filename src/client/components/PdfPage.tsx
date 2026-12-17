/**
 * PdfPage: one page surface in the reader. Unlike the original monolith, this
 * component owns exactly one page's canvas + text layer + annotation pin layer
 * + optimistic highlight layer, and reports its DOM/geometry back to the parent
 * through a PageHandle so the parent can compute selection geometry, scroll to
 * marks, and know which page a mouse-up happened on.
 * @module dsh-reader/client/components/PdfPage
 */

import { useEffect, useRef } from 'react'
import { TextLayer, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist'
import type { PdfAnnotationView } from '../../core/types.ts'
import css from '../styles/reader.module.css'

/** Geometry the parent uses for selection mapping and mark scrolling. */
export interface PageHandle {
  page: number
  canvas: HTMLCanvasElement
  textLayer: HTMLDivElement
  viewport: { width: number; height: number; scale: number }
}

/** One optimistic mark waiting for the PDF write (painted over the canvas). */
export interface PendingMark {
  key: string
  kind: 'highlight' | 'underline'
  rect: [number, number, number, number]
  color: string
}

export interface PdfPageProps {
  page: number
  doc: PDFDocumentProxy
  scale: number
  docVersion: number
  /** Comment annotations of this page (drives the pin layer). */
  comments: PdfAnnotationView[]
  /** Optimistic marks of this page (drives the highlight overlay). */
  pendingMarks: PendingMark[]
  /** False until the IntersectionObserver arms the page for heavy work. */
  armed: boolean
  /**
   * Page 1's intrinsic size (PDF units, scale 1), used to reserve this page's
   * slot before it is armed. Without it a slot must call `getPage()` to learn
   * its own height, and pdf.js resolves that by fetching the page's objects —
   * measuring all 15 pages of a 31 MB paper up front pulled ~18 MB before the
   * first pixel appeared. Pages other than the first therefore reserve space
   * from page 1's shape and only measure themselves once armed.
   */
  fallbackSize?: { width: number; height: number } | null
  /** A drag-box rectangle (CSS px, relative to this page slot) to paint. */
  boxOverlay?: { x: number; y: number; width: number; height: number } | null
  /** Report / withdraw this page's handle as DOM + geometry change. */
  onRegister: (page: number, handle: PageHandle) => void
  onUnregister: (page: number) => void
  onOpenComment: (annotation: PdfAnnotationView) => void
  /** Fired with this page's raw text items after a successful render pass. */
  onRendered: (page: number, items: Array<{ str: string; hasEOL?: boolean }>) => void
}

/** Paint the comment pins of one page into its overlay layer. */
function renderPins(
  layer: HTMLDivElement,
  comments: PdfAnnotationView[],
  viewport: { width: number; height: number; scale: number } | null,
  onOpenComment: (annotation: PdfAnnotationView) => void,
): void {
  layer.innerHTML = ''
  if (viewport === null) return
  for (const annotation of comments) {
    if (annotation.kind !== 'comment') continue
    const [x0, y0, x1, y1] = annotation.rect
    if (x0 + y0 + x1 + y1 === 0) continue
    const pin = document.createElement('button')
    pin.type = 'button'
    pin.className = css.annoPin
    pin.style.left = `${x1 * viewport.scale}px`
    pin.style.top = `${viewport.height - y1 * viewport.scale}px`
    pin.title = annotation.comment ?? ''
    pin.addEventListener('click', () => onOpenComment(annotation))
    layer.appendChild(pin)
  }
}

/** Paint the optimistic highlight/underline overlay of one page. */
function renderPendingMarks(
  layer: HTMLDivElement,
  marks: PendingMark[],
  viewport: { width: number; height: number; scale: number } | null,
): void {
  layer.innerHTML = ''
  if (viewport === null) return
  for (const mark of marks) {
    const [x0, y0, x1, y1] = mark.rect
    if (x0 + y0 + x1 + y1 === 0) continue
    const el = document.createElement('div')
    el.className = mark.kind === 'underline' ? css.hlUnderline : css.hlOverlay
    el.style.left = `${x0 * viewport.scale}px`
    el.style.top = `${viewport.height - y1 * viewport.scale}px`
    el.style.width = `${Math.max((x1 - x0) * viewport.scale, 2)}px`
    el.style.height = `${Math.max((y1 - y0) * viewport.scale, 4)}px`
    if (mark.kind === 'highlight') el.style.background = mark.color
    layer.appendChild(el)
  }
}

/** One PDF page surface. */
export function PdfPage({
  page,
  doc,
  scale,
  docVersion,
  comments,
  pendingMarks,
  armed,
  fallbackSize,
  boxOverlay,
  onRegister,
  onUnregister,
  onOpenComment,
  onRendered,
}: PdfPageProps): JSX.Element {
  const slotRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const annoLayerRef = useRef<HTMLDivElement>(null)
  const highlightLayerRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<{ width: number; height: number; scale: number } | null>(null)
  const renderTaskRef = useRef<RenderTask | null>(null)

  // Reserve the slot's exact space so the continuous scrollbar stays stable.
  //
  // Measuring costs a `getPage()`, and pdf.js resolves that by fetching the
  // page's objects — doing it for every page meant a 31 MB / 15-page paper
  // pulled ~18 MB before anything was drawn. So: page 1 always measures (every
  // other slot falls back to its shape), and any other page measures itself for
  // real once the IntersectionObserver arms it, which is when it actually needs
  // its canvas registered anyway.
  useEffect(() => {
    let cancelled = false
    const measure = async (): Promise<void> => {
      if (page !== 1 && !armed) {
        // Fall back to page 1's shape, or to letter proportions until page 1 has
        // been measured (that happens one effect later). Either way the slot is
        // reserved immediately, and this effect re-runs with the real size — the
        // point is to never block on, or pay for, this page's own getPage().
        const size = fallbackSize ?? { width: 612, height: 792 }
        const slot = slotRef.current
        if (slot !== null) {
          slot.style.width = `${size.width * scale}px`
          slot.style.height = `${size.height * scale}px`
        }
        return
      }
      try {
        const pageProxy = await doc.getPage(page)
        if (cancelled) return
        const viewport = pageProxy.getViewport({ scale })
        viewportRef.current = { width: viewport.width, height: viewport.height, scale }
        const slot = slotRef.current
        if (slot !== null) {
          slot.style.width = `${viewport.width}px`
          slot.style.height = `${viewport.height}px`
        }
        const canvas = canvasRef.current
        const textLayer = textLayerRef.current
        if (canvas !== null && textLayer !== null) {
          onRegister(page, { page, canvas, textLayer, viewport: viewportRef.current })
        }
      } catch (err) {
        if (!cancelled) console.error(`[dsh-reader] measure page ${page} failed:`, err)
      }
    }
    void measure()
    return () => {
      cancelled = true
      onUnregister(page)
    }
  }, [doc, page, scale, armed, fallbackSize])

  // Paint the canvas and overlay the text layer once armed (heavy work).
  useEffect(() => {
    if (!armed) return undefined
    let cancelled = false
    const render = async (): Promise<void> => {
      const canvas = canvasRef.current
      const textLayerEl = textLayerRef.current
      if (canvas === null || textLayerEl === null) return
      try {
        const pageProxy = await doc.getPage(page)
        if (cancelled) return
        // Re-derive the viewport from the CURRENT scale here instead of reading
        // the async measure effect's viewportRef: when the parent refits (e.g.
        // the tree panel collapses or the window resizes) both effects rerun
        // concurrently, and the renderer must not paint with a stale viewport
        // — otherwise the canvas keeps its old CSS size and a band of stage
        // background shows up beside the text (the "background covers text"
        // symptom). The measure effect still fixes the placeholder slot size.
        const viewport = pageProxy.getViewport({ scale })
        viewportRef.current = viewport
        const dpr = window.devicePixelRatio || 1
        if (renderTaskRef.current !== null) {
          renderTaskRef.current.cancel()
          renderTaskRef.current = null
        }
        canvas.width = Math.floor(viewport.width * dpr)
        canvas.height = Math.floor(viewport.height * dpr)
        canvas.style.width = `${viewport.width}px`
        canvas.style.height = `${viewport.height}px`
        const context = canvas.getContext('2d')
        if (context !== null) {
          const renderViewport = pageProxy.getViewport({ scale: scale * dpr })
          const task = pageProxy.render({ canvasContext: context, viewport: renderViewport })
          renderTaskRef.current = task
          await task.promise
          renderTaskRef.current = null
        }
        if (cancelled) return
        // Reuse an already-built text layer as long as the geometry it was laid
        // out for is unchanged. pdf.js' TextLayer measures every span once (one
        // measureText + style resolution per span); a dense page carries 200-500
        // spans, so rebuilding on every re-arm made scrolling a 10-page paper
        // cost ~30 s of layout work with single frames of several seconds.
        const builtScale = textLayerEl.dataset.builtScale
        const builtDoc = textLayerEl.dataset.builtDoc
        if (
          builtScale === String(viewport.scale)
          && builtDoc === String(docVersion)
          && textLayerEl.childNodes.length > 0
        ) {
          onRendered(page, (await pageProxy.getTextContent()).items as unknown as Array<{ str: string; hasEOL?: boolean }>)
          onRegister(page, { page, canvas, textLayer: textLayerEl, viewport })
          return
        }
        const textContent = await pageProxy.getTextContent()
        if (cancelled) return
        // Lay the text layer out OFF the document, then attach it in one go.
        //
        // pdf.js' TextLayer appends one span and immediately measures it (one
        // measureText + style read per span). While the container is in the
        // document, every such read forces the browser to flush ALL pending
        // DOM changes first, and that flush grows with the number of spans
        // already inserted: a 490-span page cost ~10 s of style/layout work
        // (measured: 20 ms per span). The same 490 spans built in a detached
        // container take ~2 ms, and attaching the finished layer ~22 ms.
        // The DOM result is identical, so selection and hit-testing are too.
        textLayerEl.innerHTML = ''
        const host = document.createElement('div')
        host.className = textLayerEl.className
        host.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none'
        host.style.width = `${viewport.width}px`
        host.style.height = `${viewport.height}px`
        host.style.setProperty('--scale-factor', String(viewport.scale))
        const textLayer = new TextLayer({ textContentSource: textContent, container: host, viewport })
        await textLayer.render()
        if (cancelled) return
        textLayerEl.style.setProperty('--scale-factor', String(viewport.scale))
        while (host.firstChild !== null) textLayerEl.append(host.firstChild)
        textLayerEl.dataset.builtScale = String(viewport.scale)
        textLayerEl.dataset.builtDoc = String(docVersion)
        // The canvas now shows the authoritative marks; hand the text items
        // to the parent so the AI "current page" scope can use them without
        // re-parsing the page.
        onRendered(page, textContent.items as unknown as Array<{ str: string; hasEOL?: boolean }>)
        onRegister(page, { page, canvas, textLayer: textLayerEl, viewport })
      } catch (err) {
        if (!cancelled) console.error(`[dsh-reader] render page ${page} failed:`, err)
      }
    }
    void render()
    return () => {
      cancelled = true
      if (renderTaskRef.current !== null) {
        renderTaskRef.current.cancel()
        renderTaskRef.current = null
      }
    }
  }, [doc, page, scale, armed, docVersion, onRendered])

  // Release the bitmap of a page that fell out of the retention band — and
  // NOTHING else.
  //
  // The canvas is the expensive part (width * height * dpr² * 4 bytes of pixel
  // buffer that the compositor must keep ready), so a 0x0 backing store hands
  // that memory back at once while the slot keeps its measured size and the
  // scrollbar never moves. The text layer is deliberately kept: rebuilding it
  // is the single most expensive thing this component does.
  //
  // Skipped while a render is in flight — that effect's cleanup cancelled it
  // and the re-arm owns the surface.
  useEffect(() => {
    if (armed) return
    const canvas = canvasRef.current
    if (canvas === null || renderTaskRef.current !== null) return
    if (canvas.width > 0 || canvas.height > 0) {
      canvas.width = 0
      canvas.height = 0
    }
  }, [armed])

  // Re-draw comment pins whenever the page's comments / scale change.
  useEffect(() => {
    const layer = annoLayerRef.current
    if (layer !== null) renderPins(layer, comments, viewportRef.current, onOpenComment)
  }, [comments, scale])

  // Re-draw the optimistic overlay whenever this page's marks change.
  useEffect(() => {
    const layer = highlightLayerRef.current
    if (layer !== null) renderPendingMarks(layer, pendingMarks, viewportRef.current)
  }, [pendingMarks])

  return (
    <div className={css.pageSlot} data-page={page} data-page-doc={docVersion} ref={slotRef}>
      <div className={css.pageWrap}>
        <canvas ref={canvasRef} className={css.stageCanvas} data-page={page} />
        <div ref={highlightLayerRef} className={css.highlightLayer} />
        <div key={`${page}-${docVersion}`} ref={textLayerRef} className={css.textLayer} data-page={page} />
        <div ref={annoLayerRef} className={css.annoLayer} />
        {boxOverlay !== null && boxOverlay !== undefined && (
          <div
            className={css.boxOverlay}
            style={{ left: boxOverlay.x, top: boxOverlay.y, width: boxOverlay.width, height: boxOverlay.height }}
          />
        )}
      </div>
    </div>
  )
}
