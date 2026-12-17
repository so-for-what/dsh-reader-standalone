/**
 * PDF stage: renders every page of the open PDF as a continuous scrolling
 * column of `PdfPage` surfaces (each carrying its own canvas + TextLayer +
 * annotation pins + optimistic highlight overlay). Pages are lazy-loaded with
 * an IntersectionObserver (armed only when near the viewport), share one
 * effective scale, and navigation (prev / next / outline / search / note-jump)
 * scrolls the target page into view instead of repainting a single page. A
 * mouse-up selection is split across every involved page: each page's own text
 * layer yields its PDF-space geometry and quote, so a cross-page highlight /
 * underline writes one annotation per page, and a comment anchors to the
 * starting page only.
 * @module dsh-reader/client/components/PdfStage
 */

import { Suspense, lazy, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist'
import { fileUrl, ReaderApi } from '../api.ts'
import { DEFAULT_OCR_MODEL, OCR_MODELS, type AnnotationKind, type OcrTask, type PdfAnnotationView } from '../../core/types.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { OutlinePanel } from './OutlinePanel.tsx'
import { SearchPanel } from './SearchPanel.tsx'
import { ReferencesPanel } from './ReferencesPanel.tsx'
import { GlossaryPopup } from './GlossaryPopup.tsx'
import { PdfPage, type PageHandle, type PendingMark } from './PdfPage.tsx'
import { captureCssRegion, capturePdfRegion } from './selection-capture.ts'
import { useDialogSizing } from '../use-dialog-size.ts'

// Markdown rendering (markdown-it + KaTeX, ~650 KB) is only needed to show an
// OCR result or an AI answer, so a reader who just opens a paper must not pay
// for it. Kept behind a dynamic import so opening a PDF pulls the PDF code only.
const MarkdownRenderer = lazy(() => import('./MarkdownRenderer.tsx').then((m) => ({ default: m.MarkdownRenderer })))
import {
  findTextMatches,
  geometryForSpanRange,
  rectMatches,
  splitSelection,
  type PageGeometry,
  type SpanLike,
} from './selection-geometry.ts'

/** The host serves the pdf.js worker at this same-origin route. */
GlobalWorkerOptions.workerSrc = '/dsh-reader/pdf-worker'

/** Zoom step and bounds for the manual zoom control. */
const ZOOM_STEP = 0.25
const ZOOM_MIN = 0.5
const ZOOM_MAX = 4.5
/** Fallback scale before the first page measures the fit-width scale. */
const DEFAULT_SCALE = 1.3

/** Highlight swatches shown in the selection toolbar (classic reader palette). */
const HIGHLIGHT_COLORS = ['#FFD54F', '#A5D6A7', '#90CAF9', '#EF9A9A'] as const

/** Default highlight color when none is picked. */
const DEFAULT_HIGHLIGHT = HIGHLIGHT_COLORS[0]

export interface PdfStageProps {
  store: LibraryStore
  /** Open the AI assistant popup (translate / explain / ask). */
  onOpenAi: () => void
  /** Open the “find similar papers” seeded with the current PDF's title. */
  onFindSimilar?: () => void
}

/** One optimistic mark plus the page it belongs to (for per-page filtering). */
interface PerPageMark extends PendingMark {
  page: number
}

/** Join pdf.js text items into readable plain text (EOL → newline). */
function joinTextItems(items: ReadonlyArray<{ str: string; hasEOL?: boolean }>): string {
  let out = ''
  for (const item of items) {
    out += item.str
    out += item.hasEOL === true ? '\n' : ' '
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** The PDF page stage (continuous-scroll pages + selection toolbar). */
export function PdfStage({ store, onOpenAi, onFindSimilar }: PdfStageProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const root = state.root
  const path = state.selected

  const stageBodyRef = useRef<HTMLDivElement>(null)
  const handlesRef = useRef<Map<number, PageHandle>>(new Map())
  const armedRef = useRef<Set<number>>(new Set())
  /** Page slots by page number, so arming never has to query the DOM. */
  const slotsRef = useRef<Map<number, HTMLElement>>(new Map())
  const currentRef = useRef(1)
  const lastPathRef = useRef<string | null>(null)
  /** Scroll position to restore after a PDF reload (an annotation write). */
  const restoreScrollRef = useRef<number | null>(null)
  /** The rel whose saved-page jump has already been applied this open. */
  const jumpedSavedRef = useRef<string | null>(null)
  /** Throttle timer for the last-read page write-back. */
  const pageSaveTimerRef = useRef<number | null>(null)
  /** The rel the page write-back was last armed for (switch-away persistence). */
  const pageSaveArmedRef = useRef<string | null>(null)

  /** In-flight drag state of the selection toolbar (pointer capture). */
  const barDragRef = useRef<{ startX: number; startY: number; anchorTop: number; anchorLeft: number } | null>(null)

  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [current, setCurrent] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  /** Re-render kicker when the armed page set grows (IntersectionObserver). */
  const [armedTick, setArmedTick] = useState(0)
  /** Page 1's intrinsic size (scale 1); sizes every placeholder slot without a getPage(). */
  const [basePageSize, setBasePageSize] = useState<{ width: number; height: number } | null>(null)
  const [quote, setQuote] = useState<string | null>(null)
  const [geomPages, setGeomPages] = useState<PageGeometry[]>([])
  const [comment, setComment] = useState('')
  const [anchoring, setAnchoring] = useState(false)
  const [saving, setSaving] = useState(false)
  const [selAnchor, setSelAnchor] = useState<{ top: number; left: number } | null>(null)
  const [barCollapsed, setBarCollapsed] = useState(false)
  const [barDragging, setBarDragging] = useState(false)
  const [activeComment, setActiveComment] = useState<PdfAnnotationView | null>(null)
  const [commentDraft, setCommentDraft] = useState('')
  const [copied, setCopied] = useState(false)
  const [pendingMarks, setPendingMarks] = useState<PerPageMark[]>([])
  const [zoom, setZoom] = useState(DEFAULT_SCALE)
  const [fitScale, setFitScale] = useState(DEFAULT_SCALE)
  const [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit')
  const effectiveScale = zoomMode === 'fit' ? fitScale : zoom
  const [exporting, setExporting] = useState(false)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [refsOpen, setRefsOpen] = useState(false)
  const [glossaryOpen, setGlossaryOpen] = useState(false)
  /** Free drag-box selection mode (for formulas / scans that select poorly). */
  const [boxSelecting, setBoxSelecting] = useState(false)
  /** The drag in progress: its page and the CSS rect relative to that page. */
  const [boxDrag, setBoxDrag] = useState<{ page: number; x0: number; y0: number; x1: number; y1: number } | null>(null)
  /** Region-recognition dialog state (captured image, task, model, result). */
  const [ocrOpen, setOcrOpen] = useState(false)
  const [ocrImage, setOcrImage] = useState<string | null>(null)
  const [ocrTask, setOcrTask] = useState<OcrTask>('formula')
  const [ocrModel, setOcrModel] = useState<string>(DEFAULT_OCR_MODEL)
  const [ocrLoading, setOcrLoading] = useState(false)
  const [ocrResult, setOcrResult] = useState('')
  const [ocrCsv, setOcrCsv] = useState('')
  const [ocrError, setOcrError] = useState<string | null>(null)
  const [ocrCopied, setOcrCopied] = useState(false)

  /** Drag-resize + fullscreen for the OCR dialog (separate remembered size). */
  const ocrDialogSizing = useDialogSizing('dsh-reader:ocr-dialog-size')

  // Load the PDF document whenever the open file or its annotation set changes.
  useEffect(() => {
    const api = new ReaderApi()
    let cancelled = false
    let loadedDoc: PDFDocumentProxy | null = null
    if (root === '' || path === null) return undefined
    const keepPage = lastPathRef.current === path
    lastPathRef.current = path
    // Remember the viewport before the DOM (and scrollbar) is torn down: an
    // annotation write reloads the PDF, and the reader should stay put.
    const previousTop = stageBodyRef.current?.scrollTop ?? 0

    const load = async (): Promise<void> => {
      setLoading(true)
      setError(null)
      setDoc(null)
      setPageCount(0)
      setQuote(null)
      setGeomPages([])
      setComment('')
      setAnchoring(false)
      setPendingMarks([])
      armedRef.current = new Set()
      setArmedTick((tick) => tick + 1)
      try {
        // Load by URL, not by bytes: the host advertises `accept-ranges`, so
        // pdf.js fetches the trailer/xref and then only the pages it is about
        // to draw. Downloading the whole file first is what made a 30 MB paper
        // take tens of seconds to open over a slow link.
        loadedDoc = await getDocument({
          url: fileUrl(root, path),
          // Do not pull the rest of the document in the background: on a slow
          // or metered link that competes with the page the reader is waiting
          // for. Pages load as they are scrolled to.
          disableAutoFetch: true,
          // Without this, pdf.js keeps the *whole* response of its opening
          // probe request and streams the document out of it — measured on a
          // 20 MB paper, opening it transferred all 20 MB. pdf.js only cancels
          // that full-body request when streaming is off AND ranges are
          // supported (`!isStreamingSupported && isRangeSupported`), which is
          // exactly this combination: every byte then arrives through ranged
          // requests for the pages actually being drawn.
          disableStream: true,
          // The browser bundle loses pdf.js's import.meta.url asset defaults;
          // the host serves CMaps and standard fonts at these prefixes so CJK
          // and symbol-encoded PDFs render instead of dropping glyphs.
          cMapUrl: '/dsh-reader/assets/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/dsh-reader/assets/standard_fonts/',
        }).promise
        if (cancelled) {
          void loadedDoc.destroy()
          return
        }
        setDoc(loadedDoc)
        setPageCount(loadedDoc.numPages)
        store.setTotalPages(loadedDoc.numPages)
        const keep = keepPage ? Math.min(currentRef.current, loadedDoc.numPages) : 1
        currentRef.current = keep
        setCurrent(keep)
        restoreScrollRef.current = keepPage ? previousTop : null
      } catch (err) {
        if (!cancelled) {
          console.error('[dsh-reader] PDF load failed:', err)
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void load()
    return () => {
      cancelled = true
      if (loadedDoc !== null) void loadedDoc.destroy()
    }
  }, [root, path, state.docVersion, store])

  // Fit-width scale: one scale for every page (they share one reading column),
  // derived from page 1's intrinsic width and the container width. Re-measured
  // in fit mode when the container resizes.
  const recomputeFit = useCallback(async (): Promise<void> => {
    if (zoomMode !== 'fit' || doc === null) return
    const el = stageBodyRef.current
    if (el === null || el.clientWidth <= 0) return
    try {
      const page = await doc.getPage(1)
      const base = page.getViewport({ scale: 1 })
      const avail = Math.max(el.clientWidth - 32, 240)
      setFitScale(Math.min(Math.max(avail / base.width, ZOOM_MIN), ZOOM_MAX))
    } catch {
      // ignore measurement failures; the manual zoom still works
    }
  }, [zoomMode, doc])

  useEffect(() => { void recomputeFit() }, [recomputeFit])

  // Page 1's intrinsic size, published to every page slot as its fallback shape.
  // Sizing a slot otherwise costs a `getPage()` call, and pdf.js resolves that by
  // fetching the page's objects — so measuring all 15 pages of a 31 MB paper up
  // front pulled ~18 MB before a single pixel was drawn. Deliberately independent
  // of the zoom mode: `recomputeFit` only runs in fit mode, and the fallback is
  // needed for placeholder sizing in every mode.
  useEffect(() => {
    if (doc === null) return undefined
    let cancelled = false
    void doc.getPage(1).then((page) => {
      if (cancelled) return
      const base = page.getViewport({ scale: 1 })
      setBasePageSize({ width: base.width, height: base.height })
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [doc])

  useEffect(() => {
    if (zoomMode !== 'fit' || doc === null) return
    const el = stageBodyRef.current
    if (el === null) return
    const observer = new ResizeObserver(() => void recomputeFit())
    observer.observe(el)
    return () => observer.disconnect()
  }, [recomputeFit, zoomMode, doc])

  // IntersectionObserver lazy loading: pages are armed (heavy render) only once
  // they come near the viewport, and DISARMED again once they fall outside a
  // retention band around it.
  //
  // Why the band and not "arm once, keep forever": an armed page holds a
  // full-resolution canvas (width * height * devicePixelRatio^2 * 4 bytes) plus
  // a text layer of hundreds of absolutely positioned spans. Keeping every page
  // ever scrolled past alive made a 10-page paper hold ~11 canvases / 46 MB of
  // pixel buffers and ~3400 text nodes, and the compositor had to keep all of
  // them in the paint pipeline: scrolling the paper end to end took 23 seconds
  // with single frames of 3.9 s. With the band the live cost is bounded by the
  // viewport height instead of the document length; a page that scrolls back in
  // repaints from the (cheap) measured placeholder.
  //
  // Waits for page 1's size (`basePageSize`) before observing. Without it the
  // slots are still un-sized when this runs, every one of them counts as
  // intersecting, and the whole document is armed on open — which is exactly
  // what made a 15-page / 31 MB paper pull 14 MB to show page 1.
  useEffect(() => {
    const el = stageBodyRef.current
    if (el === null || doc === null || basePageSize === null) return
    const apply = (next: Set<number>): void => {
      const prev = armedRef.current
      let changed = next.size !== prev.size
      if (!changed) for (const page of next) { if (!prev.has(page)) { changed = true; break } }
      if (!changed) return
      armedRef.current = next
      setArmedTick((tick) => tick + 1)
    }
    const observer = new IntersectionObserver((entries) => {
      let dirty = false
      const next = new Set(armedRef.current)
      for (const entry of entries) {
        const page = Number((entry.target as HTMLElement).dataset.page)
        if (!Number.isInteger(page) || page <= 0) continue
        if (entry.isIntersecting) {
          if (!next.has(page)) { next.add(page); dirty = true }
        } else if (next.delete(page)) {
          dirty = true
        }
      }
      if (dirty) apply(next)
    }, {
      root: el,
      // A generous margin keeps the page being scrolled toward already painted,
      // so the band never shows an unpainted gap mid-scroll.
      rootMargin: '150% 0px 150% 0px',
      threshold: 0,
    })
    const slots: Element[] = []
    for (const slot of el.querySelectorAll(':scope > [data-page]')) {
      const node = slot as HTMLElement
      const page = Number(node.dataset.page)
      if (Number.isInteger(page) && page > 0) slotsRef.current.set(page, node)
      slots.push(slot)
      observer.observe(slot)
    }
    return () => {
      observer.disconnect()
      slotsRef.current.clear()
      void slots
    }
  }, [doc, pageCount, basePageSize])

  // Derive the "current page" from the scroll position (page-number display,
  // AI current-page scope, selection page): the nearest page fully reached.
  //
  // The page->offsetTop table is measured ONCE per layout generation and reused.
  // Reading `offsetTop` inside the scroll handler forces a synchronous style +
  // layout flush for every page on every animation frame: with the page column
  // growing to dozens of slots, scrolling degenerated into repeated full-document
  // reflow. Measuring up front keeps the scroll path to an array scan.
  useEffect(() => {
    const el = stageBodyRef.current
    if (el === null) return
    let raf = 0
    let offsets: Array<{ page: number; top: number }> = []
    const measure = (): void => {
      offsets = []
      for (const slot of el.querySelectorAll(':scope > [data-page]')) {
        const node = slot as HTMLElement
        const page = Number(node.dataset.page)
        if (Number.isInteger(page) && page > 0) offsets.push({ page, top: node.offsetTop })
      }
      offsets.sort((a, b) => a.top - b.top)
    }
    const update = (): void => {
      raf = 0
      // A generation can be measured before the slots settle (fonts, fit-width
      // scale), so refresh when the recorded count no longer matches the DOM.
      if (offsets.length === 0) measure()
      let page = 1
      let best = -Infinity
      const limit = el.scrollTop + 6
      for (const row of offsets) {
        if (row.top <= limit && row.top > best) { best = row.top; page = row.page }
      }
      if (page !== currentRef.current) {
        currentRef.current = page
        setCurrent(page)
      }
    }
    measure()
    const onScroll = (): void => { if (raf === 0) raf = window.requestAnimationFrame(update) }
    el.addEventListener('scroll', onScroll, { passive: true })
    update()
    return () => {
      el.removeEventListener('scroll', onScroll)
      if (raf !== 0) window.cancelAnimationFrame(raf)
    }
  }, [doc, pageCount, effectiveScale])

  // Restore the pre-reload scroll position once the new pages have measured.
  useEffect(() => {
    if (doc === null || loading) return
    const top = restoreScrollRef.current
    restoreScrollRef.current = null
    if (top === null) return undefined
    const apply = (): void => {
      const el = stageBodyRef.current
      if (el !== null) el.scrollTop = top
    }
    const raf = window.requestAnimationFrame(() => window.requestAnimationFrame(apply))
    const timer = window.setTimeout(apply, 300)
    return () => {
      window.cancelAnimationFrame(raf)
      window.clearTimeout(timer)
    }
  }, [doc, loading])

  // First open of a file: jump straight to the page we read last session. The
  // slot placeholders are measured before paint, so a scrollTop assignment now
  // lands correctly even while most pages are still lazy-loading. Progress may
  // arrive after the PDF bytes, so the jump is only "claimed" once a real saved
  // page is seen.
  useEffect(() => {
    if (doc === null || loading || path === null) return
    const saved = state.progresses[path]?.page ?? 0
    if (saved <= 1 || saved > pageCount) return
    if (jumpedSavedRef.current === path) return
    jumpedSavedRef.current = path
    const el = stageBodyRef.current
    const slot = el?.querySelector(`:scope > [data-page="${saved}"]`) as HTMLElement | null
    if (el === null || slot === null) return
    el.scrollTop = slot.offsetTop
    if (currentRef.current !== saved) {
      currentRef.current = saved
      setCurrent(saved)
    }
  }, [doc, loading, path, pageCount, state.progresses])

  // Throttled write-back of the last-read page: keep the disk quiet while the
  // user flips pages, then persist after 5 quiet seconds.
  useEffect(() => {
    if (doc === null || path === null) return undefined
    if (pageSaveTimerRef.current !== null) window.clearTimeout(pageSaveTimerRef.current)
    pageSaveTimerRef.current = window.setTimeout(() => {
      pageSaveTimerRef.current = null
      void store.savePage(path, currentRef.current)
    }, 5000)
    // Switching to another file: the old file's throttle timer is torn down, so
    // persist its page immediately on the way out.
    const armedBefore = pageSaveArmedRef.current
    pageSaveArmedRef.current = path
    if (armedBefore !== null && armedBefore !== path) {
      void store.savePage(armedBefore, currentRef.current)
    }
    return () => {
      if (pageSaveTimerRef.current !== null) {
        window.clearTimeout(pageSaveTimerRef.current)
        pageSaveTimerRef.current = null
      }
    }
  }, [doc, path, current, store])

  // True unmount (reader view closed / workspace switched): flush the current
  // page one last time so the saved page does not lag a session behind.
  useEffect(() => {
    const flush = (): void => {
      if (path !== null && currentRef.current > 0) void store.savePage(path, currentRef.current)
    }
    return flush
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Smoothly bring one page's slot to the top of the scrolling body.
  const scrollPageIntoView = useCallback((page: number): void => {
    const el = stageBodyRef.current
    if (el === null) return
    const slot = el.querySelector(`:scope > [data-page="${page}"]`) as HTMLElement | null
    if (slot !== null) el.scrollTo({ top: slot.offsetTop, behavior: 'smooth' })
  }, [])

  // Jump to an annotation: scroll its page, then the mark into view.
  useEffect(() => {
    if (state.jump === null || doc === null) return
    const { page, id } = state.jump
    const timer = window.setTimeout(() => {
      const el = stageBodyRef.current
      const annotation = state.annotations.find((item) => item.id === id)
      const handle = handlesRef.current.get(page)
      if (el !== null && annotation !== undefined && handle !== undefined) {
        const slot = el.querySelector(`:scope > [data-page="${page}"]`) as HTMLElement | null
        const slotTop = slot?.offsetTop ?? 0
        const top = Math.max(slotTop + handle.viewport.height - annotation.rect[3] * handle.viewport.scale - 32, slotTop)
        el.scrollTo({ top, behavior: 'smooth' })
      } else if (el !== null) {
        scrollPageIntoView(page)
      }
      store.clearJump()
    }, 180)
    return () => window.clearTimeout(timer)
  }, [state.jump, doc, state.annotations, store, scrollPageIntoView])

  // Scroll to a plain requested page; close the side panels.
  useEffect(() => {
    if (state.gotoPage === null || doc === null) return
    const target = Math.min(Math.max(state.gotoPage.page, 1), pageCount)
    setOutlineOpen(false)
    setSearchOpen(false)
    setRefsOpen(false)
    scrollPageIntoView(target)
    store.clearGotoPage()
  }, [state.gotoPage, doc, pageCount, store, scrollPageIntoView])

  // Focus a search hit: jump to the hit's page, then highlight the keyword's
  // occurrence with a native selection once that page's text layer renders
  // (the target page may still be lazily loading when the hit fires).
  useEffect(() => {
    if (state.searchFocus === null || doc === null) return
    const { page, keyword, occurrence } = state.searchFocus
    setOutlineOpen(false)
    scrollPageIntoView(page)
    let timer = 0
    const tryHighlight = (attempt: number): void => {
      timer = 0
      const handle = handlesRef.current.get(page)
      const layer = handle?.textLayer
      if (layer !== undefined && layer.querySelector('span') !== null) {
        const matches = findTextMatches(layer, keyword)
        const range = matches[Math.min(Math.max(occurrence, 0), matches.length - 1)]
        if (range !== undefined && layer.contains(range.startContainer)) {
          const selection = window.getSelection()
          selection?.removeAllRanges()
          selection?.addRange(range)
          // Nudge the match near the top of the scrolling body.
          const body = stageBodyRef.current
          const rangeRect = range.getBoundingClientRect()
          if (body !== null && rangeRect.width > 0 && rangeRect.height > 0) {
            const bodyRect = body.getBoundingClientRect()
            const target = body.scrollTop + (rangeRect.top - bodyRect.top) - 28
            body.scrollTo({ top: Math.max(target, 0), behavior: 'smooth' })
          }
          return
        }
      }
      if (attempt < 20) timer = window.setTimeout(() => tryHighlight(attempt + 1), 120)
    }
    tryHighlight(0)
    store.clearSearchFocus()
    return () => { if (timer !== 0) window.clearTimeout(timer) }
  }, [state.searchFocus, doc, scrollPageIntoView, store])

  const handleRegister = useCallback((page: number, handle: PageHandle): void => {
    handlesRef.current.set(page, handle)
  }, [])

  const handleUnregister = useCallback((page: number): void => {
    handlesRef.current.delete(page)
  }, [])

  const handleOpenComment = useCallback((annotation: PdfAnnotationView): void => {
    setActiveComment(annotation)
    setCommentDraft(annotation.comment ?? '')
  }, [])

  // Each PdfPage reports its rendered text items; expose them to the AI
  // sidebar's "current page" scope, and clear the page's optimistic overlay
  // once its authoritative canvas has repainted.
  const handleRendered = useCallback((page: number, items: Array<{ str: string; hasEOL?: boolean }>): void => {
    store.setPageText(page, joinTextItems(items))
    setPendingMarks((prev) => {
      if (!prev.some((mark) => mark.page === page)) return prev
      return prev.filter((mark) => mark.page !== page)
    })
  }, [store])

  const clearSelectionState = useCallback((): void => {
    setQuote(null)
    setGeomPages([])
    setComment('')
    setAnchoring(false)
    setSelAnchor(null)
    setCopied(false)
    store.clearSelection()
    window.getSelection()?.removeAllRanges()
  }, [store])

  // Copy the current selection's plain text (the whole cross-page quote) to
  // the clipboard. The async Clipboard API covers modern browsers; the legacy
  // textarea + execCommand path is the safe fallback for older engines.
  const copyQuote = useCallback((): void => {
    if (quote === null || quote === '') return
    const done = (): void => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      navigator.clipboard.writeText(quote).then(done).catch(() => {
        const ta = document.createElement('textarea')
        ta.value = quote
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        try { document.execCommand('copy') } finally { document.body.removeChild(ta) }
        done()
      })
      return
    }
    const ta = document.createElement('textarea')
    ta.value = quote
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } finally { document.body.removeChild(ta) }
    done()
  }, [quote])

  // ── region recognition (formula / content OCR) ────────────────────────────

  /** Copy an arbitrary string to the clipboard with the legacy fallback. */
  const copyTextToClipboard = useCallback((text: string, onDone: () => void): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      navigator.clipboard.writeText(text).then(onDone).catch(() => {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        try { document.execCommand('copy') } finally { document.body.removeChild(ta) }
        onDone()
      })
      return
    }
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } finally { document.body.removeChild(ta) }
    onDone()
  }, [])

  /** Open the OCR dialog with a captured image, ready to recognize. */
  const openOcrDialog = useCallback((image: string, task: OcrTask): void => {
    setOcrImage(image)
    setOcrTask(task)
    setOcrResult('')
    setOcrCsv('')
    setOcrError(null)
    setOcrCopied(false)
    setOcrOpen(true)
  }, [])

  /** Run one recognition request (explicit args, independent of state timing). */
  const runOcr = useCallback(async (image: string, task: OcrTask, model: string): Promise<void> => {
    if (ocrLoading) return
    setOcrLoading(true)
    setOcrResult('')
    setOcrCsv('')
    setOcrError(null)
    setOcrCopied(false)
    try {
      const api = new ReaderApi()
      const result = await api.recognize(image, task, model)
      if (result.ok) {
        setOcrResult(result.value.text)
        setOcrCsv(result.value.csv ?? '')
      } else setOcrError(result.error.message)
    } catch (error) {
      setOcrError(error instanceof Error ? error.message : String(error))
    } finally {
      setOcrLoading(false)
    }
  }, [ocrLoading])

  /** Find the page whose visible canvas contains a screen point. */
  const findPageAt = useCallback((clientX: number, clientY: number): { page: number; canvas: HTMLCanvasElement; rect: DOMRect } | null => {
    for (const [page, handle] of handlesRef.current) {
      const rect = handle.canvas.getBoundingClientRect()
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        return { page, canvas: handle.canvas, rect }
      }
    }
    return null
  }, [])

  // Drag-box gesture: pointerdown starts it (only in boxSelecting mode), move
  // tracks the box on its own page, pointerup finally captures the region.
  const onBoxPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (!boxSelecting) return
    const found = findPageAt(event.clientX, event.clientY)
    if (found === null) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    const x = event.clientX - found.rect.left
    const y = event.clientY - found.rect.top
    setBoxDrag({ page: found.page, x0: x, y0: y, x1: x, y1: y })
  }, [boxSelecting, findPageAt])

  const onBoxPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    setBoxDrag((previous) => {
      if (previous === null) return previous
      const rect = handlesRef.current.get(previous.page)?.canvas.getBoundingClientRect()
      if (rect === undefined) return previous
      return { ...previous, x1: event.clientX - rect.left, y1: event.clientY - rect.top }
    })
  }, [])

  const onBoxPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (boxDrag === null) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    // Recompute the final box from the pointer-up coordinates rather than the
    // state's tracked end: pointermove updates can lag the final frame, and a
    // stale x1/y1 would drop the last stretch of the drag.
    const drag = boxDrag
    setBoxDrag(null)
    const handle = handlesRef.current.get(drag.page)
    if (handle === undefined) return
    const rect = handle.canvas.getBoundingClientRect()
    const x1 = event.clientX - rect.left
    const y1 = event.clientY - rect.top
    const x = Math.min(drag.x0, x1)
    const y = Math.min(drag.y0, y1)
    const width = Math.abs(x1 - drag.x0)
    const height = Math.abs(y1 - drag.y0)
    if (width < 6 || height < 6) return
    const image = captureCssRegion(handle.canvas, handle.viewport, { x, y, width, height })
    if (image === null) {
      setOcrError(t('ocr.captureFailed'))
      setOcrOpen(true)
      return
    }
    openOcrDialog(image, 'content')
  }, [boxDrag, openOcrDialog])

  /** Capture the current selection's first page region and recognize it. */
  const requestSelectionOcr = useCallback((task: OcrTask): void => {
    const first = geomPages[0]
    if (first === undefined) return
    const handle = handlesRef.current.get(first.page)
    if (handle === undefined) return
    const image = capturePdfRegion(handle.canvas, handle.viewport, first.rect)
    if (image === null) {
      setOcrError(t('ocr.captureFailed'))
      setOcrOpen(true)
      return
    }
    openOcrDialog(image, task)
    void runOcr(image, task, ocrModel)
  }, [geomPages, ocrModel, openOcrDialog, runOcr])

  /** Toggle the free drag-box recognition mode (drops any pending selection). */
  const toggleBoxSelecting = useCallback((): void => {
    const next = !boxSelecting
    setBoxSelecting(next)
    setBoxDrag(null)
    if (next) clearSelectionState()
  }, [boxSelecting, clearSelectionState])

  /** Copy the recognized LaTeX / Markdown source to the clipboard. */
  const copyOcr = useCallback((): void => {
    if (ocrResult === '') return
    copyTextToClipboard(ocrResult, () => {
      setOcrCopied(true)
      window.setTimeout(() => setOcrCopied(false), 1500)
    })
  }, [ocrResult, copyTextToClipboard])

  /** Copy the recognized table as CSV (table task only). */
  const copyOcrCsv = useCallback((): void => {
    if (ocrCsv === '') return
    copyTextToClipboard(ocrCsv, () => {
      setOcrCopied(true)
      window.setTimeout(() => setOcrCopied(false), 1500)
    })
  }, [ocrCsv, copyTextToClipboard])

  // Drag the selection toolbar around the stage: pressing the bar itself (not
  // a button / input) grabs it with pointer capture, pointermove nudges the
  // anchor, pointerup drops the grab. The dragged position persists until the
  // next in-page selection re-anchors it.
  const startBarDrag = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (selAnchor === null) return
    if (event.target instanceof Element && event.target.closest('button,textarea,input,select') !== null) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    barDragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      anchorTop: selAnchor.top,
      anchorLeft: selAnchor.left,
    }
    setBarDragging(true)
  }, [selAnchor])

  const moveBarDrag = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = barDragRef.current
    if (drag === null) return
    event.preventDefault()
    setSelAnchor({
      top: Math.max(drag.anchorTop + (event.clientY - drag.startY), 0),
      left: Math.max(drag.anchorLeft + (event.clientX - drag.startX), 0),
    })
  }, [])

  const endBarDrag = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (barDragRef.current === null) return
    barDragRef.current = null
    setBarDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }, [])

  // Moving around drops any pending selection so marks can never land on a
  // page that is no longer in view.
  const goPage = useCallback((next: number): void => {
    clearSelectionState()
    scrollPageIntoView(next)
  }, [clearSelectionState, scrollPageIntoView])

  // Dismiss the selection toolbar when the user taps somewhere that clearly
  // abandons the selection (WPS-style: the floating popup lives only while the
  // selection is active). Clicks INSIDE a PDF page keep the selection — the
  // user may be about to extend or refine the pick, and the browser owns the
  // re-selection; the native highlight staying visible is what makes precise
  // word-level picks feel free instead of "sticky". Clicks inside the bar / the
  // AI dialog are ignored entirely (they act on the snapshot of the selection).
  useEffect(() => {
    if (quote === null) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Element) {
        if (target.closest('[data-sel-bar]') !== null) return
        if (target.closest('[data-ai-overlay]') !== null) return
        if (target.closest('[data-glossary-overlay]') !== null) return
        if (target.closest('[data-page]') !== null) return
      }
      clearSelectionState()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [quote, clearSelectionState])

  const doExport = useCallback(async (): Promise<void> => {
    if (exporting) return
    setExporting(true)
    try {
      const result = await store.exportNotes()
      if (!result.ok && state.annotationsError !== null) setError(state.annotationsError)
    } finally {
      setExporting(false)
    }
  }, [exporting, store, state.annotationsError])

  // Fallback for selections whose DOM edges carry no data-page (the drag ended
  // on a page gutter or between lazy-loaded slots): pick every page whose
  // canvas the selection rect overlaps and compute the geometry from the
  // spans it touches, so the toolbar still appears for boundary drags.
  const fallbackGeometriesForRect = useCallback((r: DOMRect): PageGeometry[] => {
    const out: PageGeometry[] = []
    for (const [page, handle] of handlesRef.current) {
      const lr = handle.canvas.getBoundingClientRect()
      const overlapW = Math.min(r.right, lr.right) - Math.max(r.left, lr.left)
      const overlapH = Math.min(r.bottom, lr.bottom) - Math.max(r.top, lr.top)
      if (overlapW <= 0 || overlapH <= 0) continue
      const spans = Array.from(handle.textLayer.querySelectorAll('span'))
      const selected: number[] = []
      for (let index = 0; index < spans.length; index += 1) {
        const spanRect = spans[index].getBoundingClientRect()
        const sw = Math.min(r.right, spanRect.right) - Math.max(r.left, spanRect.left)
        const sh = Math.min(r.bottom, spanRect.bottom) - Math.max(r.top, spanRect.top)
        if (sw > 0 && sh > 0) selected.push(index)
      }
      if (selected.length === 0) continue
      const first = selected[0]
      const last = selected[selected.length - 1]
      const pageRect = handle.canvas.getBoundingClientRect()
      const geo = geometryForSpanRange(
        spans as SpanLike[],
        first, 0, spans[first].textContent?.length ?? 1,
        last, spans[last].textContent?.length ?? 0, spans[last].textContent?.length ?? 0,
        { left: pageRect.left, top: pageRect.top },
        handle.viewport,
      )
      if (geo !== null) out.push({ page, ...geo })
    }
    return out
  }, [])

  const onMouseUp = useCallback((): void => {
    // In drag-box mode the mouse gestures belong to the box, not the selection.
    if (boxSelecting || boxDrag !== null) return
    const selection = window.getSelection()
    const text = selection === null ? '' : selection.toString().trim()
    // Capture the range and its screen rect BEFORE doing anything with it.
    let rect = null as DOMRect | null
    let selRange = null as Range | null
    if (selection !== null && selection.rangeCount > 0) {
      selRange = selection.getRangeAt(0)
      rect = selRange.getBoundingClientRect()
    }
    // Deliberately KEEP the native selection: the browser's real highlight
    // stays visible so the user can see exactly which glyphs were picked.
    // Clearing it here made precise selections feel "sticky" (the blue band
    // vanished and only the full-span highlight bar remained, so a word-level
    // pick looked like a whole-line pick). It is removed on a later action or
    // when the toolbar is dismissed.
    if (text === '' || selRange === null) { window.getSelection()?.removeAllRanges(); return }

    // Split the range across every page whose text layer it touches: each page
    // contributes its own PDF-space geometry and page-local quote.
    let geometries = splitSelection(
      selRange,
      (page) => handlesRef.current.get(page)?.textLayer,
      (page) => {
        const handle = handlesRef.current.get(page)
        if (handle === undefined) return { left: 0, top: 0 }
        const pageRect = handle.canvas.getBoundingClientRect()
        return { left: pageRect.left, top: pageRect.top }
      },
      (page) => {
        const handle = handlesRef.current.get(page)
        return handle !== undefined ? handle.viewport : { width: 0, height: 0, scale: 1 }
      },
    )
    // Robustness fallback: dragging to a page boundary (e.g. exactly at the end
    // of a page) can leave a selection edge on the empty gutter or the next
    // slot, where no `data-page` ancestor exists — the split then finds no
    // geometry and the toolbar never appears. Re-resolve the pages from the
    // selection's own bounding rect and compute against each overlapping page.
    if (geometries.length === 0 && rect !== null && rect.width > 0 && rect.height > 0) {
      geometries = fallbackGeometriesForRect(rect)
    }
    if (geometries.length === 0) return

    // Always show the toolbar. If the selection overlaps an existing mark, the
    // toolbar offers "remove" instead of "add" — WPS/知云 style: 划取 → 选择 → 消除.
    setQuote(text)
    setGeomPages(geometries)
    setComment('')
    setAnchoring(false)
    setBarCollapsed(false)
    if (rect !== null && rect.width > 0) {
      // Keep the toolbar inside the viewport (rough width/height estimate).
      const barW = 460
      const barH = 56
      const left = Math.min(Math.max(rect.left + rect.width / 2, barW / 2 + 8), Math.max(window.innerWidth - barW / 2 - 8, barW / 2 + 8))
      const top = Math.max(rect.top, barH + 8)
      setSelAnchor({ top, left })
    } else {
      setSelAnchor(null)
    }
    store.setSelection(text, geometries[0]?.page ?? currentRef.current)
  }, [store, boxSelecting, boxDrag])

  // Write one annotation per involved page (highlight/underline), carrying
  // each page's own quote slice; written in one pass so the PDF reloads once.
  const writeMarks = async (kind: 'highlight' | 'underline', color?: string): Promise<void> => {
    if (geomPages.length === 0) return
    setSaving(true)
    await store.addAnnotations(geomPages.map((geometry) => ({
      page: geometry.page,
      kind,
      rect: geometry.rect,
      quadpoints: geometry.quadpoints,
      color: kind === 'highlight' ? color : undefined,
      quote: geometry.quote,
    })))
    setSaving(false)
    clearSelectionState()
  }

  const mark = async (kind: 'highlight' | 'underline', color?: string): Promise<void> => {
    if (quote === null || geomPages.length === 0) return
    // Optimistic paint: one overlay on each involved page; the canvas repaint
    // after the PDF write becomes the authoritative render and drops them.
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    setPendingMarks((prev) => [
      ...prev,
      ...geomPages.map((geometry) => ({ key: `${geometry.page}-${stamp}`, page: geometry.page, kind, rect: geometry.rect, color: color ?? DEFAULT_HIGHLIGHT })),
    ])
    await writeMarks(kind, color)
  }

  const saveComment = async (): Promise<void> => {
    if (quote === null || comment.trim() === '') return
    const start = geomPages[0]
    if (start === undefined) return
    setSaving(true)
    // Comments anchor to the starting page only (one comment per passage).
    await store.addAnnotation({ page: start.page, kind: 'comment', rect: start.rect, comment: comment.trim() })
    setSaving(false)
    clearSelectionState()
  }

  // Does the current selection overlap an existing mark on any of its pages?
  const matchedHighlight = geomPages.some(
    (geometry) => state.annotations.some((item) => item.page === geometry.page && item.kind === 'highlight' && rectMatches(item.rect, geometry.rect)))
  const matchedUnderline = geomPages.some(
    (geometry) => state.annotations.some((item) => item.page === geometry.page && item.kind === 'underline' && rectMatches(item.rect, geometry.rect)))

  const removeMark = async (kind: 'highlight' | 'underline'): Promise<void> => {
    if (geomPages.length === 0) return
    const matches = state.annotations.filter(
      (annotation) => annotation.kind === kind && geomPages.some((geometry) => geometry.page === annotation.page && rectMatches(annotation.rect, geometry.rect)))
    if (matches.length === 0) return
    setSaving(true)
    await store.removeAnnotations(matches.map((item) => item.id))
    setSaving(false)
    clearSelectionState()
  }

  // Delete/Backspace removes the selected mark (classic reader shortcut).
  useEffect(() => {
    if (quote === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') return
      if (matchedHighlight && matchedUnderline) {
        void removeMark('highlight')
        void removeMark('underline')
      } else if (matchedHighlight) {
        void removeMark('highlight')
      } else if (matchedUnderline) {
        void removeMark('underline')
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [quote, matchedHighlight, matchedUnderline, geomPages, state.annotations, removeMark])

  if (error !== null) {
    return <div className={css.stageEmpty}>{t('stage.error')}{'\u2002'}{error}</div>
  }
  if (loading || doc === null) {
    return <div className={css.stageEmpty}>{t('stage.loading')}</div>
  }

  // Every page is a slot; unarmed pages keep a measured placeholder so the
  // continuous scrollbar is stable while only near-viewport pages paint.
  void armedTick
  const pages: JSX.Element[] = []
  for (let page = 1; page <= pageCount; page += 1) {
    const pageAnnotations = state.annotations.filter((annotation) => annotation.page === page)
    const pageMarks = pendingMarks.filter((mark) => mark.page === page)
    pages.push(
      <PdfPage
        key={page}
        page={page}
        doc={doc}
        scale={effectiveScale}
        docVersion={state.docVersion}
        comments={pageAnnotations}
        pendingMarks={pageMarks}
        armed={armedRef.current.has(page)}
        fallbackSize={basePageSize}
        onRegister={handleRegister}
        onUnregister={handleUnregister}
        onOpenComment={handleOpenComment}
        onRendered={handleRendered}
        boxOverlay={boxDrag !== null && boxDrag.page === page
          ? { x: Math.min(boxDrag.x0, boxDrag.x1), y: Math.min(boxDrag.y0, boxDrag.y1), width: Math.abs(boxDrag.x1 - boxDrag.x0), height: Math.abs(boxDrag.y1 - boxDrag.y0) }
          : null}
      />
    )
  }

  return (
    <>
      <div className={css.stageBar}>
        <button type="button" className={css.pageBtn} disabled={current <= 1} onClick={() => goPage(Math.max(1, current - 1))}>
          {t('stage.prev')}
        </button>
        <span>{fill(t('stage.page'), { current, total: pageCount })}</span>
        <button type="button" className={css.pageBtn} disabled={current >= pageCount} onClick={() => goPage(Math.min(pageCount, current + 1))}>
          {t('stage.next')}
        </button>
        <span className={css.stageSpacer} />
        <button type="button" className={css.pageBtn} onClick={() => { setZoomMode('manual'); setZoom((z) => Math.max(ZOOM_MIN, z - ZOOM_STEP)) }}>-</button>
        <span className={css.zoomValue}>{Math.round(effectiveScale * 100)}%</span>
        <button type="button" className={css.pageBtn} onClick={() => { setZoomMode('manual'); setZoom((z) => Math.min(ZOOM_MAX, z + ZOOM_STEP)) }}>+</button>
        <button type="button" className={`${css.pageBtn} ${zoomMode === 'fit' ? css.pageBtnActive : ''}`} onClick={() => setZoomMode('fit')}>
          {t('stage.fit')}
        </button>
        <span className={css.stageSpacer} />
        <button type="button" className={`${css.pageBtn} ${outlineOpen ? css.pageBtnActive : ''}`} onClick={() => { setOutlineOpen((v) => !v); setSearchOpen(false); setRefsOpen(false) }}>
          {t('outline.title')}
        </button>
        <button type="button" className={`${css.pageBtn} ${searchOpen ? css.pageBtnActive : ''}`} onClick={() => { setSearchOpen((v) => !v); setOutlineOpen(false); setRefsOpen(false) }}>
          {t('search.title')}
        </button>
        <button type="button" className={`${css.pageBtn} ${refsOpen ? css.pageBtnActive : ''}`} onClick={() => { setRefsOpen((v) => !v); setOutlineOpen(false); setSearchOpen(false) }} title={t('refs.titleHint')}>
          {t('refs.title')}
        </button>
        <button type="button" className={css.pageBtn} onClick={onOpenAi}>{t('ai.title')}</button>
        {onFindSimilar !== undefined && (
          <button type="button" className={css.pageBtn} onClick={onFindSimilar} title={t('recommend.similarHint')}>
            {t('recommend.similar')}
          </button>
        )}
        <button
          type="button"
          className={`${css.pageBtn} ${boxSelecting ? css.pageBtnActive : ''}`}
          onClick={toggleBoxSelecting}
          title={t('ocr.boxTitle')}
        >
          {t('ocr.box')}
        </button>
        {boxSelecting && <span className={css.ocrBoxHint}>{t('ocr.boxHint')}</span>}
        <button type="button" className={css.pageBtn} disabled={exporting} onClick={() => void doExport()}>
          {exporting ? t('note.saving') : t('note.export')}
        </button>
      </div>
      <div
        className={`${css.stageBody} ${boxSelecting ? css.stageBodySelecting : ''}`}
        ref={stageBodyRef}
        onMouseUp={onMouseUp}
        onPointerDown={onBoxPointerDown}
        onPointerMove={onBoxPointerMove}
        onPointerUp={onBoxPointerUp}
        onPointerCancel={onBoxPointerUp}
      >
        {pages}
        {quote !== null && geomPages.length > 0 && (
          <div
            data-sel-bar=""
            className={`${css.selectionBar} ${barDragging ? css.selectionBarDragging : ''}`}
            style={selAnchor !== null ? { top: selAnchor.top, left: selAnchor.left } : { top: '20%', left: '50%' }}
            onPointerDown={startBarDrag}
            onPointerMove={moveBarDrag}
            onPointerUp={endBarDrag}
            onPointerCancel={endBarDrag}
          >
            {barCollapsed
              ? (
                <button type="button" className={css.selBtnGhost} onClick={() => setBarCollapsed(false)}>
                  <span className={css.selQuote}>{quote}</span>
                  <span className={css.selExpand}>{'···'}</span>
                </button>
              )
              : !anchoring
                ? (matchedHighlight || matchedUnderline)
                  ? (
                    // Already marked: offer removal (划取 → 选择 → 消除).
                    <>
                      <span className={css.selQuote}>{quote}</span>
                      <button type="button" className={css.selBtnGhost} title={t('mark.copy')} onClick={() => void copyQuote()}>
                        {copied ? t('mark.copied') : t('mark.copy')}
                      </button>
                      {matchedHighlight && (
                        <button type="button" className={css.selBtnDanger} disabled={saving} onClick={() => void removeMark('highlight')}>
                          {t('mark.highlightOff')}
                        </button>
                      )}
                      {matchedUnderline && (
                        <button type="button" className={css.selBtnDanger} disabled={saving} onClick={() => void removeMark('underline')}>
                          {t('mark.underlineOff')}
                        </button>
                      )}
                      <span className={css.selDivider} />
                      <button type="button" className={css.selToolBtn} disabled={saving} title={t('mark.comment')} onClick={() => setAnchoring(true)}>
                        <span className={css.commentGlyph}>{'“…”'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} title={t('ai.title')} onClick={onOpenAi}>
                        <span className={css.aiGlyph}>{'AI'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} title={t('glossary.title')} onClick={() => setGlossaryOpen(true)}>
                        <span className={css.termGlyph}>{'术'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} title={t('ocr.formula')} onClick={() => requestSelectionOcr('formula')}>
                        <span className={css.ocrGlyph}>{'ƒ'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} title={t('ocr.content')} onClick={() => requestSelectionOcr('content')}>
                        <span className={css.ocrGlyph}>{'Md'}</span>
                      </button>
                      <span className={css.selDivider} />
                      <button type="button" className={css.selBtnGhost} onClick={clearSelectionState}>{t('note.cancel')}</button>
                      <button type="button" className={css.selBtnGhost} onClick={() => setBarCollapsed(true)}>{'-'}</button>
                    </>
                  )
                  : (
                    <>
                      <span className={css.selQuote}>{quote}</span>
                      <button type="button" className={css.selBtnGhost} title={t('mark.copy')} onClick={() => void copyQuote()}>
                        {copied ? t('mark.copied') : t('mark.copy')}
                      </button>
                      {HIGHLIGHT_COLORS.map((color) => (
                        <button
                          key={color}
                          type="button"
                          className={css.hlColor}
                          style={{ background: color }}
                          disabled={saving}
                          title={t('mark.highlight')}
                          onClick={() => void mark('highlight', color)}
                        />
                      ))}
                      <span className={css.selDivider} />
                      <button type="button" className={css.selToolBtn} disabled={saving} title={t('mark.underline')} onClick={() => void mark('underline')}>
                        <span className={css.underlineGlyph}>{'U'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} disabled={saving} title={t('mark.comment')} onClick={() => setAnchoring(true)}>
                        <span className={css.commentGlyph}>{'“…”'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} title={t('ai.title')} onClick={onOpenAi}>
                        <span className={css.aiGlyph}>{'AI'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} title={t('glossary.title')} onClick={() => setGlossaryOpen(true)}>
                        <span className={css.termGlyph}>{'术'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} title={t('ocr.formula')} onClick={() => requestSelectionOcr('formula')}>
                        <span className={css.ocrGlyph}>{'ƒ'}</span>
                      </button>
                      <button type="button" className={css.selToolBtn} title={t('ocr.content')} onClick={() => requestSelectionOcr('content')}>
                        <span className={css.ocrGlyph}>{'Md'}</span>
                      </button>
                      <span className={css.selDivider} />
                      <button type="button" className={css.selBtnGhost} onClick={clearSelectionState}>{t('note.cancel')}</button>
                      <button type="button" className={css.selBtnGhost} onClick={() => setBarCollapsed(true)}>{'-'}</button>
                    </>
                  )
                : (
                  <>
                    <textarea
                      className={css.annotInput}
                      value={comment}
                      autoFocus
                      onChange={(event) => setComment(event.target.value)}
                      placeholder={t('note.placeholder')}
                    />
                    <button type="button" className={css.selBtn} disabled={saving || comment.trim() === ''} onClick={() => void saveComment()}>
                      {saving ? t('note.saving') : t('note.save')}
                    </button>
                    <button type="button" className={css.selBtnGhost} onClick={clearSelectionState}>{t('note.cancel')}</button>
                  </>
                )}
          </div>
        )}
      </div>
      {outlineOpen && doc !== null && (
        <OutlinePanel store={store} doc={doc} onClose={() => setOutlineOpen(false)} />
      )}
      {searchOpen && (
        <SearchPanel store={store} totalPages={pageCount} onClose={() => setSearchOpen(false)} />
      )}
      {refsOpen && (
        <ReferencesPanel store={store} pdf={path ?? ''} onClose={() => setRefsOpen(false)} />
      )}
      {ocrOpen && (
        <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) setOcrOpen(false) }}>
          <div
            className={`${css.aiDialog} ${ocrDialogSizing.fullscreen ? css.aiDialogFullscreen : ''}`}
            ref={ocrDialogSizing.dialogRef}
            style={ocrDialogSizing.dialogStyle}
          >
            <div className={css.aiDialogHeader} {...ocrDialogSizing.headerDragProps}>
              <span className={css.aiTitle}>{t('ocr.title')}</span>
              <span className={css.aiHeaderActions}>
                <button
                  type="button"
                  className={css.aiClose}
                  onClick={ocrDialogSizing.toggleFullscreen}
                  title={ocrDialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint')}
                >
                  {ocrDialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen')}
                </button>
                <button type="button" className={css.aiClose} onClick={() => setOcrOpen(false)}>{t('ai.close')}</button>
              </span>
            </div>
            <div className={css.aiBar}>
              <select className={css.aiSelect} value={ocrTask} onChange={(event) => setOcrTask(event.target.value as OcrTask)}>
                <option value="formula">{t('ocr.taskFormula')}</option>
                <option value="content">{t('ocr.taskContent')}</option>
                <option value="table">{t('ocr.taskTable')}</option>
              </select>
              <select className={css.aiSelect} value={ocrModel} onChange={(event) => setOcrModel(event.target.value)}>
                {OCR_MODELS.map((model) => (
                  <option key={model} value={model}>{model}</option>
                ))}
              </select>
              <button
                type="button"
                className={css.aiRunBtn}
                disabled={ocrLoading || ocrImage === null}
                onClick={() => { if (ocrImage !== null) void runOcr(ocrImage, ocrTask, ocrModel) }}
              >
                {ocrLoading ? t('ocr.running') : t('ocr.run')}
              </button>
            </div>
            {ocrImage !== null && (
              <div className={css.ocrPreview}>
                <img src={ocrImage} alt={t('ocr.previewAlt')} />
              </div>
            )}
            {ocrResult !== '' && (
              <div className={css.ocrResult}>
                <div className={css.ocrResultHead}>
                  <span>{t('ocr.result')}</span>
                  <button type="button" className={css.aiCopyBtn} onClick={copyOcr}>
                    {ocrCopied ? t('ai.copied') : t('ocr.copySource')}
                  </button>
                  {ocrTask === 'table' && ocrCsv !== '' && (
                    <button type="button" className={css.aiCopyBtn} onClick={copyOcrCsv}>
                      {t('ocr.copyCsv')}
                    </button>
                  )}
                </div>
                <div className={css.ocrResultBody}>
                  <Suspense fallback={null}>
                    <MarkdownRenderer markdown={ocrResult} />
                  </Suspense>
                </div>
                <div className={css.aiMdHint}>{t('ocr.disclaimer')}</div>
              </div>
            )}
            {ocrError !== null && <div className={css.aiError}>{ocrError}</div>}
            <div className={css.aiResize} {...ocrDialogSizing.resizeHandleProps} />
          </div>
        </div>
      )}
      {activeComment !== null && (
        <div className={css.commentOverlay} onClick={() => setActiveComment(null)}>
          <div className={css.commentPop} onClick={(event) => event.stopPropagation()}>
            <div className={css.commentPopHeader}>
              <span>{t('mark.comment')} · P{activeComment.page}</span>
              <button type="button" className={css.aiClose} onClick={() => setActiveComment(null)}>{t('ai.close')}</button>
            </div>
            <textarea
              className={css.annotInput}
              value={commentDraft}
              autoFocus
              onChange={(event) => setCommentDraft(event.target.value)}
              placeholder={t('note.placeholder')}
            />
            <div className={css.commentPopActions}>
              <button
                type="button"
                className={css.selBtn}
                disabled={commentDraft.trim() === ''}
                onClick={() => { void store.updateAnnotation(activeComment.id, commentDraft.trim()); setActiveComment(null); }}
              >
                {t('note.save')}
              </button>
              <button type="button" className={css.noteDelete} onClick={() => { void store.removeAnnotation(activeComment.id); setActiveComment(null); }}>{t('note.delete')}</button>
            </div>
          </div>
        </div>
      )}
      {glossaryOpen && quote !== null && (
        <GlossaryPopup root={root} selection={quote} onClose={() => setGlossaryOpen(false)} />
      )}
    </>
  )
}
