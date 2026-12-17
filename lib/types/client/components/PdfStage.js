import { jsxs as _jsxs, jsx as _jsx, Fragment as _Fragment } from "react/jsx-runtime";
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
import { Suspense, lazy, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import { fileUrl, ReaderApi } from "../api.js";
import { DEFAULT_OCR_MODEL, OCR_MODELS } from "../../core/types.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { OutlinePanel } from "./OutlinePanel.js";
import { SearchPanel } from "./SearchPanel.js";
import { ReferencesPanel } from "./ReferencesPanel.js";
import { GlossaryPopup } from "./GlossaryPopup.js";
import { PdfPage } from "./PdfPage.js";
import { captureCssRegion, capturePdfRegion } from "./selection-capture.js";
import { useDialogSizing } from "../use-dialog-size.js";
// Markdown rendering (markdown-it + KaTeX, ~650 KB) is only needed to show an
// OCR result or an AI answer, so a reader who just opens a paper must not pay
// for it. Kept behind a dynamic import so opening a PDF pulls the PDF code only.
const MarkdownRenderer = lazy(() => import('./MarkdownRenderer.tsx').then((m) => ({ default: m.MarkdownRenderer })));
import { findTextMatches, geometryForSpanRange, rectMatches, splitSelection, } from "./selection-geometry.js";
/** The host serves the pdf.js worker at this same-origin route. */
GlobalWorkerOptions.workerSrc = '/dsh-reader/pdf-worker';
/** Zoom step and bounds for the manual zoom control. */
const ZOOM_STEP = 0.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4.5;
/** Fallback scale before the first page measures the fit-width scale. */
const DEFAULT_SCALE = 1.3;
/** Highlight swatches shown in the selection toolbar (classic reader palette). */
const HIGHLIGHT_COLORS = ['#FFD54F', '#A5D6A7', '#90CAF9', '#EF9A9A'];
/** Default highlight color when none is picked. */
const DEFAULT_HIGHLIGHT = HIGHLIGHT_COLORS[0];
/** Join pdf.js text items into readable plain text (EOL → newline). */
function joinTextItems(items) {
    let out = '';
    for (const item of items) {
        out += item.str;
        out += item.hasEOL === true ? '\n' : ' ';
    }
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
/** The PDF page stage (continuous-scroll pages + selection toolbar). */
export function PdfStage({ store, onOpenAi, onFindSimilar }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const root = state.root;
    const path = state.selected;
    const stageBodyRef = useRef(null);
    const handlesRef = useRef(new Map());
    const armedRef = useRef(new Set());
    /** Page slots by page number, so arming never has to query the DOM. */
    const slotsRef = useRef(new Map());
    const currentRef = useRef(1);
    const lastPathRef = useRef(null);
    /** Scroll position to restore after a PDF reload (an annotation write). */
    const restoreScrollRef = useRef(null);
    /** The rel whose saved-page jump has already been applied this open. */
    const jumpedSavedRef = useRef(null);
    /** Throttle timer for the last-read page write-back. */
    const pageSaveTimerRef = useRef(null);
    /** The rel the page write-back was last armed for (switch-away persistence). */
    const pageSaveArmedRef = useRef(null);
    /** In-flight drag state of the selection toolbar (pointer capture). */
    const barDragRef = useRef(null);
    const [doc, setDoc] = useState(null);
    const [pageCount, setPageCount] = useState(0);
    const [current, setCurrent] = useState(1);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    /** Re-render kicker when the armed page set grows (IntersectionObserver). */
    const [armedTick, setArmedTick] = useState(0);
    /** Page 1's intrinsic size (scale 1); sizes every placeholder slot without a getPage(). */
    const [basePageSize, setBasePageSize] = useState(null);
    const [quote, setQuote] = useState(null);
    const [geomPages, setGeomPages] = useState([]);
    const [comment, setComment] = useState('');
    const [anchoring, setAnchoring] = useState(false);
    const [saving, setSaving] = useState(false);
    const [selAnchor, setSelAnchor] = useState(null);
    const [barCollapsed, setBarCollapsed] = useState(false);
    const [barDragging, setBarDragging] = useState(false);
    const [activeComment, setActiveComment] = useState(null);
    const [commentDraft, setCommentDraft] = useState('');
    const [copied, setCopied] = useState(false);
    const [pendingMarks, setPendingMarks] = useState([]);
    const [zoom, setZoom] = useState(DEFAULT_SCALE);
    const [fitScale, setFitScale] = useState(DEFAULT_SCALE);
    const [zoomMode, setZoomMode] = useState('fit');
    const effectiveScale = zoomMode === 'fit' ? fitScale : zoom;
    const [exporting, setExporting] = useState(false);
    const [outlineOpen, setOutlineOpen] = useState(false);
    const [searchOpen, setSearchOpen] = useState(false);
    const [refsOpen, setRefsOpen] = useState(false);
    const [glossaryOpen, setGlossaryOpen] = useState(false);
    /** Free drag-box selection mode (for formulas / scans that select poorly). */
    const [boxSelecting, setBoxSelecting] = useState(false);
    /** The drag in progress: its page and the CSS rect relative to that page. */
    const [boxDrag, setBoxDrag] = useState(null);
    /** Region-recognition dialog state (captured image, task, model, result). */
    const [ocrOpen, setOcrOpen] = useState(false);
    const [ocrImage, setOcrImage] = useState(null);
    const [ocrTask, setOcrTask] = useState('formula');
    const [ocrModel, setOcrModel] = useState(DEFAULT_OCR_MODEL);
    const [ocrLoading, setOcrLoading] = useState(false);
    const [ocrResult, setOcrResult] = useState('');
    const [ocrCsv, setOcrCsv] = useState('');
    const [ocrError, setOcrError] = useState(null);
    const [ocrCopied, setOcrCopied] = useState(false);
    /** Drag-resize + fullscreen for the OCR dialog (separate remembered size). */
    const ocrDialogSizing = useDialogSizing('dsh-reader:ocr-dialog-size');
    // Load the PDF document whenever the open file or its annotation set changes.
    useEffect(() => {
        const api = new ReaderApi();
        let cancelled = false;
        let loadedDoc = null;
        if (root === '' || path === null)
            return undefined;
        const keepPage = lastPathRef.current === path;
        lastPathRef.current = path;
        // Remember the viewport before the DOM (and scrollbar) is torn down: an
        // annotation write reloads the PDF, and the reader should stay put.
        const previousTop = stageBodyRef.current?.scrollTop ?? 0;
        const load = async () => {
            setLoading(true);
            setError(null);
            setDoc(null);
            setPageCount(0);
            setQuote(null);
            setGeomPages([]);
            setComment('');
            setAnchoring(false);
            setPendingMarks([]);
            armedRef.current = new Set();
            setArmedTick((tick) => tick + 1);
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
                }).promise;
                if (cancelled) {
                    void loadedDoc.destroy();
                    return;
                }
                setDoc(loadedDoc);
                setPageCount(loadedDoc.numPages);
                store.setTotalPages(loadedDoc.numPages);
                const keep = keepPage ? Math.min(currentRef.current, loadedDoc.numPages) : 1;
                currentRef.current = keep;
                setCurrent(keep);
                restoreScrollRef.current = keepPage ? previousTop : null;
            }
            catch (err) {
                if (!cancelled) {
                    console.error('[dsh-reader] PDF load failed:', err);
                    setError(err instanceof Error ? err.message : String(err));
                }
            }
            finally {
                if (!cancelled)
                    setLoading(false);
            }
        };
        void load();
        return () => {
            cancelled = true;
            if (loadedDoc !== null)
                void loadedDoc.destroy();
        };
    }, [root, path, state.docVersion, store]);
    // Fit-width scale: one scale for every page (they share one reading column),
    // derived from page 1's intrinsic width and the container width. Re-measured
    // in fit mode when the container resizes.
    const recomputeFit = useCallback(async () => {
        if (zoomMode !== 'fit' || doc === null)
            return;
        const el = stageBodyRef.current;
        if (el === null || el.clientWidth <= 0)
            return;
        try {
            const page = await doc.getPage(1);
            const base = page.getViewport({ scale: 1 });
            const avail = Math.max(el.clientWidth - 32, 240);
            setFitScale(Math.min(Math.max(avail / base.width, ZOOM_MIN), ZOOM_MAX));
        }
        catch {
            // ignore measurement failures; the manual zoom still works
        }
    }, [zoomMode, doc]);
    useEffect(() => { void recomputeFit(); }, [recomputeFit]);
    // Page 1's intrinsic size, published to every page slot as its fallback shape.
    // Sizing a slot otherwise costs a `getPage()` call, and pdf.js resolves that by
    // fetching the page's objects — so measuring all 15 pages of a 31 MB paper up
    // front pulled ~18 MB before a single pixel was drawn. Deliberately independent
    // of the zoom mode: `recomputeFit` only runs in fit mode, and the fallback is
    // needed for placeholder sizing in every mode.
    useEffect(() => {
        if (doc === null)
            return undefined;
        let cancelled = false;
        void doc.getPage(1).then((page) => {
            if (cancelled)
                return;
            const base = page.getViewport({ scale: 1 });
            setBasePageSize({ width: base.width, height: base.height });
        }).catch(() => undefined);
        return () => { cancelled = true; };
    }, [doc]);
    useEffect(() => {
        if (zoomMode !== 'fit' || doc === null)
            return;
        const el = stageBodyRef.current;
        if (el === null)
            return;
        const observer = new ResizeObserver(() => void recomputeFit());
        observer.observe(el);
        return () => observer.disconnect();
    }, [recomputeFit, zoomMode, doc]);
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
        const el = stageBodyRef.current;
        if (el === null || doc === null || basePageSize === null)
            return;
        const apply = (next) => {
            const prev = armedRef.current;
            let changed = next.size !== prev.size;
            if (!changed)
                for (const page of next) {
                    if (!prev.has(page)) {
                        changed = true;
                        break;
                    }
                }
            if (!changed)
                return;
            armedRef.current = next;
            setArmedTick((tick) => tick + 1);
        };
        const observer = new IntersectionObserver((entries) => {
            let dirty = false;
            const next = new Set(armedRef.current);
            for (const entry of entries) {
                const page = Number(entry.target.dataset.page);
                if (!Number.isInteger(page) || page <= 0)
                    continue;
                if (entry.isIntersecting) {
                    if (!next.has(page)) {
                        next.add(page);
                        dirty = true;
                    }
                }
                else if (next.delete(page)) {
                    dirty = true;
                }
            }
            if (dirty)
                apply(next);
        }, {
            root: el,
            // A generous margin keeps the page being scrolled toward already painted,
            // so the band never shows an unpainted gap mid-scroll.
            rootMargin: '150% 0px 150% 0px',
            threshold: 0,
        });
        const slots = [];
        for (const slot of el.querySelectorAll(':scope > [data-page]')) {
            const node = slot;
            const page = Number(node.dataset.page);
            if (Number.isInteger(page) && page > 0)
                slotsRef.current.set(page, node);
            slots.push(slot);
            observer.observe(slot);
        }
        return () => {
            observer.disconnect();
            slotsRef.current.clear();
            void slots;
        };
    }, [doc, pageCount, basePageSize]);
    // Derive the "current page" from the scroll position (page-number display,
    // AI current-page scope, selection page): the nearest page fully reached.
    //
    // The page->offsetTop table is measured ONCE per layout generation and reused.
    // Reading `offsetTop` inside the scroll handler forces a synchronous style +
    // layout flush for every page on every animation frame: with the page column
    // growing to dozens of slots, scrolling degenerated into repeated full-document
    // reflow. Measuring up front keeps the scroll path to an array scan.
    useEffect(() => {
        const el = stageBodyRef.current;
        if (el === null)
            return;
        let raf = 0;
        let offsets = [];
        const measure = () => {
            offsets = [];
            for (const slot of el.querySelectorAll(':scope > [data-page]')) {
                const node = slot;
                const page = Number(node.dataset.page);
                if (Number.isInteger(page) && page > 0)
                    offsets.push({ page, top: node.offsetTop });
            }
            offsets.sort((a, b) => a.top - b.top);
        };
        const update = () => {
            raf = 0;
            // A generation can be measured before the slots settle (fonts, fit-width
            // scale), so refresh when the recorded count no longer matches the DOM.
            if (offsets.length === 0)
                measure();
            let page = 1;
            let best = -Infinity;
            const limit = el.scrollTop + 6;
            for (const row of offsets) {
                if (row.top <= limit && row.top > best) {
                    best = row.top;
                    page = row.page;
                }
            }
            if (page !== currentRef.current) {
                currentRef.current = page;
                setCurrent(page);
            }
        };
        measure();
        const onScroll = () => { if (raf === 0)
            raf = window.requestAnimationFrame(update); };
        el.addEventListener('scroll', onScroll, { passive: true });
        update();
        return () => {
            el.removeEventListener('scroll', onScroll);
            if (raf !== 0)
                window.cancelAnimationFrame(raf);
        };
    }, [doc, pageCount, effectiveScale]);
    // Restore the pre-reload scroll position once the new pages have measured.
    useEffect(() => {
        if (doc === null || loading)
            return;
        const top = restoreScrollRef.current;
        restoreScrollRef.current = null;
        if (top === null)
            return undefined;
        const apply = () => {
            const el = stageBodyRef.current;
            if (el !== null)
                el.scrollTop = top;
        };
        const raf = window.requestAnimationFrame(() => window.requestAnimationFrame(apply));
        const timer = window.setTimeout(apply, 300);
        return () => {
            window.cancelAnimationFrame(raf);
            window.clearTimeout(timer);
        };
    }, [doc, loading]);
    // First open of a file: jump straight to the page we read last session. The
    // slot placeholders are measured before paint, so a scrollTop assignment now
    // lands correctly even while most pages are still lazy-loading. Progress may
    // arrive after the PDF bytes, so the jump is only "claimed" once a real saved
    // page is seen.
    useEffect(() => {
        if (doc === null || loading || path === null)
            return;
        const saved = state.progresses[path]?.page ?? 0;
        if (saved <= 1 || saved > pageCount)
            return;
        if (jumpedSavedRef.current === path)
            return;
        jumpedSavedRef.current = path;
        const el = stageBodyRef.current;
        const slot = el?.querySelector(`:scope > [data-page="${saved}"]`);
        if (el === null || slot === null)
            return;
        el.scrollTop = slot.offsetTop;
        if (currentRef.current !== saved) {
            currentRef.current = saved;
            setCurrent(saved);
        }
    }, [doc, loading, path, pageCount, state.progresses]);
    // Throttled write-back of the last-read page: keep the disk quiet while the
    // user flips pages, then persist after 5 quiet seconds.
    useEffect(() => {
        if (doc === null || path === null)
            return undefined;
        if (pageSaveTimerRef.current !== null)
            window.clearTimeout(pageSaveTimerRef.current);
        pageSaveTimerRef.current = window.setTimeout(() => {
            pageSaveTimerRef.current = null;
            void store.savePage(path, currentRef.current);
        }, 5000);
        // Switching to another file: the old file's throttle timer is torn down, so
        // persist its page immediately on the way out.
        const armedBefore = pageSaveArmedRef.current;
        pageSaveArmedRef.current = path;
        if (armedBefore !== null && armedBefore !== path) {
            void store.savePage(armedBefore, currentRef.current);
        }
        return () => {
            if (pageSaveTimerRef.current !== null) {
                window.clearTimeout(pageSaveTimerRef.current);
                pageSaveTimerRef.current = null;
            }
        };
    }, [doc, path, current, store]);
    // True unmount (reader view closed / workspace switched): flush the current
    // page one last time so the saved page does not lag a session behind.
    useEffect(() => {
        const flush = () => {
            if (path !== null && currentRef.current > 0)
                void store.savePage(path, currentRef.current);
        };
        return flush;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    // Smoothly bring one page's slot to the top of the scrolling body.
    const scrollPageIntoView = useCallback((page) => {
        const el = stageBodyRef.current;
        if (el === null)
            return;
        const slot = el.querySelector(`:scope > [data-page="${page}"]`);
        if (slot !== null)
            el.scrollTo({ top: slot.offsetTop, behavior: 'smooth' });
    }, []);
    // Jump to an annotation: scroll its page, then the mark into view.
    useEffect(() => {
        if (state.jump === null || doc === null)
            return;
        const { page, id } = state.jump;
        const timer = window.setTimeout(() => {
            const el = stageBodyRef.current;
            const annotation = state.annotations.find((item) => item.id === id);
            const handle = handlesRef.current.get(page);
            if (el !== null && annotation !== undefined && handle !== undefined) {
                const slot = el.querySelector(`:scope > [data-page="${page}"]`);
                const slotTop = slot?.offsetTop ?? 0;
                const top = Math.max(slotTop + handle.viewport.height - annotation.rect[3] * handle.viewport.scale - 32, slotTop);
                el.scrollTo({ top, behavior: 'smooth' });
            }
            else if (el !== null) {
                scrollPageIntoView(page);
            }
            store.clearJump();
        }, 180);
        return () => window.clearTimeout(timer);
    }, [state.jump, doc, state.annotations, store, scrollPageIntoView]);
    // Scroll to a plain requested page; close the side panels.
    useEffect(() => {
        if (state.gotoPage === null || doc === null)
            return;
        const target = Math.min(Math.max(state.gotoPage.page, 1), pageCount);
        setOutlineOpen(false);
        setSearchOpen(false);
        setRefsOpen(false);
        scrollPageIntoView(target);
        store.clearGotoPage();
    }, [state.gotoPage, doc, pageCount, store, scrollPageIntoView]);
    // Focus a search hit: jump to the hit's page, then highlight the keyword's
    // occurrence with a native selection once that page's text layer renders
    // (the target page may still be lazily loading when the hit fires).
    useEffect(() => {
        if (state.searchFocus === null || doc === null)
            return;
        const { page, keyword, occurrence } = state.searchFocus;
        setOutlineOpen(false);
        scrollPageIntoView(page);
        let timer = 0;
        const tryHighlight = (attempt) => {
            timer = 0;
            const handle = handlesRef.current.get(page);
            const layer = handle?.textLayer;
            if (layer !== undefined && layer.querySelector('span') !== null) {
                const matches = findTextMatches(layer, keyword);
                const range = matches[Math.min(Math.max(occurrence, 0), matches.length - 1)];
                if (range !== undefined && layer.contains(range.startContainer)) {
                    const selection = window.getSelection();
                    selection?.removeAllRanges();
                    selection?.addRange(range);
                    // Nudge the match near the top of the scrolling body.
                    const body = stageBodyRef.current;
                    const rangeRect = range.getBoundingClientRect();
                    if (body !== null && rangeRect.width > 0 && rangeRect.height > 0) {
                        const bodyRect = body.getBoundingClientRect();
                        const target = body.scrollTop + (rangeRect.top - bodyRect.top) - 28;
                        body.scrollTo({ top: Math.max(target, 0), behavior: 'smooth' });
                    }
                    return;
                }
            }
            if (attempt < 20)
                timer = window.setTimeout(() => tryHighlight(attempt + 1), 120);
        };
        tryHighlight(0);
        store.clearSearchFocus();
        return () => { if (timer !== 0)
            window.clearTimeout(timer); };
    }, [state.searchFocus, doc, scrollPageIntoView, store]);
    const handleRegister = useCallback((page, handle) => {
        handlesRef.current.set(page, handle);
    }, []);
    const handleUnregister = useCallback((page) => {
        handlesRef.current.delete(page);
    }, []);
    const handleOpenComment = useCallback((annotation) => {
        setActiveComment(annotation);
        setCommentDraft(annotation.comment ?? '');
    }, []);
    // Each PdfPage reports its rendered text items; expose them to the AI
    // sidebar's "current page" scope, and clear the page's optimistic overlay
    // once its authoritative canvas has repainted.
    const handleRendered = useCallback((page, items) => {
        store.setPageText(page, joinTextItems(items));
        setPendingMarks((prev) => {
            if (!prev.some((mark) => mark.page === page))
                return prev;
            return prev.filter((mark) => mark.page !== page);
        });
    }, [store]);
    const clearSelectionState = useCallback(() => {
        setQuote(null);
        setGeomPages([]);
        setComment('');
        setAnchoring(false);
        setSelAnchor(null);
        setCopied(false);
        store.clearSelection();
        window.getSelection()?.removeAllRanges();
    }, [store]);
    // Copy the current selection's plain text (the whole cross-page quote) to
    // the clipboard. The async Clipboard API covers modern browsers; the legacy
    // textarea + execCommand path is the safe fallback for older engines.
    const copyQuote = useCallback(() => {
        if (quote === null || quote === '')
            return;
        const done = () => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
        };
        if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
            navigator.clipboard.writeText(quote).then(done).catch(() => {
                const ta = document.createElement('textarea');
                ta.value = quote;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                try {
                    document.execCommand('copy');
                }
                finally {
                    document.body.removeChild(ta);
                }
                done();
            });
            return;
        }
        const ta = document.createElement('textarea');
        ta.value = quote;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
            document.execCommand('copy');
        }
        finally {
            document.body.removeChild(ta);
        }
        done();
    }, [quote]);
    // ── region recognition (formula / content OCR) ────────────────────────────
    /** Copy an arbitrary string to the clipboard with the legacy fallback. */
    const copyTextToClipboard = useCallback((text, onDone) => {
        if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
            navigator.clipboard.writeText(text).then(onDone).catch(() => {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                try {
                    document.execCommand('copy');
                }
                finally {
                    document.body.removeChild(ta);
                }
                onDone();
            });
            return;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
            document.execCommand('copy');
        }
        finally {
            document.body.removeChild(ta);
        }
        onDone();
    }, []);
    /** Open the OCR dialog with a captured image, ready to recognize. */
    const openOcrDialog = useCallback((image, task) => {
        setOcrImage(image);
        setOcrTask(task);
        setOcrResult('');
        setOcrCsv('');
        setOcrError(null);
        setOcrCopied(false);
        setOcrOpen(true);
    }, []);
    /** Run one recognition request (explicit args, independent of state timing). */
    const runOcr = useCallback(async (image, task, model) => {
        if (ocrLoading)
            return;
        setOcrLoading(true);
        setOcrResult('');
        setOcrCsv('');
        setOcrError(null);
        setOcrCopied(false);
        try {
            const api = new ReaderApi();
            const result = await api.recognize(image, task, model);
            if (result.ok) {
                setOcrResult(result.value.text);
                setOcrCsv(result.value.csv ?? '');
            }
            else
                setOcrError(result.error.message);
        }
        catch (error) {
            setOcrError(error instanceof Error ? error.message : String(error));
        }
        finally {
            setOcrLoading(false);
        }
    }, [ocrLoading]);
    /** Find the page whose visible canvas contains a screen point. */
    const findPageAt = useCallback((clientX, clientY) => {
        for (const [page, handle] of handlesRef.current) {
            const rect = handle.canvas.getBoundingClientRect();
            if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
                return { page, canvas: handle.canvas, rect };
            }
        }
        return null;
    }, []);
    // Drag-box gesture: pointerdown starts it (only in boxSelecting mode), move
    // tracks the box on its own page, pointerup finally captures the region.
    const onBoxPointerDown = useCallback((event) => {
        if (!boxSelecting)
            return;
        const found = findPageAt(event.clientX, event.clientY);
        if (found === null)
            return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const x = event.clientX - found.rect.left;
        const y = event.clientY - found.rect.top;
        setBoxDrag({ page: found.page, x0: x, y0: y, x1: x, y1: y });
    }, [boxSelecting, findPageAt]);
    const onBoxPointerMove = useCallback((event) => {
        setBoxDrag((previous) => {
            if (previous === null)
                return previous;
            const rect = handlesRef.current.get(previous.page)?.canvas.getBoundingClientRect();
            if (rect === undefined)
                return previous;
            return { ...previous, x1: event.clientX - rect.left, y1: event.clientY - rect.top };
        });
    }, []);
    const onBoxPointerUp = useCallback((event) => {
        if (boxDrag === null)
            return;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
        // Recompute the final box from the pointer-up coordinates rather than the
        // state's tracked end: pointermove updates can lag the final frame, and a
        // stale x1/y1 would drop the last stretch of the drag.
        const drag = boxDrag;
        setBoxDrag(null);
        const handle = handlesRef.current.get(drag.page);
        if (handle === undefined)
            return;
        const rect = handle.canvas.getBoundingClientRect();
        const x1 = event.clientX - rect.left;
        const y1 = event.clientY - rect.top;
        const x = Math.min(drag.x0, x1);
        const y = Math.min(drag.y0, y1);
        const width = Math.abs(x1 - drag.x0);
        const height = Math.abs(y1 - drag.y0);
        if (width < 6 || height < 6)
            return;
        const image = captureCssRegion(handle.canvas, handle.viewport, { x, y, width, height });
        if (image === null) {
            setOcrError(t('ocr.captureFailed'));
            setOcrOpen(true);
            return;
        }
        openOcrDialog(image, 'content');
    }, [boxDrag, openOcrDialog]);
    /** Capture the current selection's first page region and recognize it. */
    const requestSelectionOcr = useCallback((task) => {
        const first = geomPages[0];
        if (first === undefined)
            return;
        const handle = handlesRef.current.get(first.page);
        if (handle === undefined)
            return;
        const image = capturePdfRegion(handle.canvas, handle.viewport, first.rect);
        if (image === null) {
            setOcrError(t('ocr.captureFailed'));
            setOcrOpen(true);
            return;
        }
        openOcrDialog(image, task);
        void runOcr(image, task, ocrModel);
    }, [geomPages, ocrModel, openOcrDialog, runOcr]);
    /** Toggle the free drag-box recognition mode (drops any pending selection). */
    const toggleBoxSelecting = useCallback(() => {
        const next = !boxSelecting;
        setBoxSelecting(next);
        setBoxDrag(null);
        if (next)
            clearSelectionState();
    }, [boxSelecting, clearSelectionState]);
    /** Copy the recognized LaTeX / Markdown source to the clipboard. */
    const copyOcr = useCallback(() => {
        if (ocrResult === '')
            return;
        copyTextToClipboard(ocrResult, () => {
            setOcrCopied(true);
            window.setTimeout(() => setOcrCopied(false), 1500);
        });
    }, [ocrResult, copyTextToClipboard]);
    /** Copy the recognized table as CSV (table task only). */
    const copyOcrCsv = useCallback(() => {
        if (ocrCsv === '')
            return;
        copyTextToClipboard(ocrCsv, () => {
            setOcrCopied(true);
            window.setTimeout(() => setOcrCopied(false), 1500);
        });
    }, [ocrCsv, copyTextToClipboard]);
    // Drag the selection toolbar around the stage: pressing the bar itself (not
    // a button / input) grabs it with pointer capture, pointermove nudges the
    // anchor, pointerup drops the grab. The dragged position persists until the
    // next in-page selection re-anchors it.
    const startBarDrag = useCallback((event) => {
        if (selAnchor === null)
            return;
        if (event.target instanceof Element && event.target.closest('button,textarea,input,select') !== null)
            return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        barDragRef.current = {
            startX: event.clientX,
            startY: event.clientY,
            anchorTop: selAnchor.top,
            anchorLeft: selAnchor.left,
        };
        setBarDragging(true);
    }, [selAnchor]);
    const moveBarDrag = useCallback((event) => {
        const drag = barDragRef.current;
        if (drag === null)
            return;
        event.preventDefault();
        setSelAnchor({
            top: Math.max(drag.anchorTop + (event.clientY - drag.startY), 0),
            left: Math.max(drag.anchorLeft + (event.clientX - drag.startX), 0),
        });
    }, []);
    const endBarDrag = useCallback((event) => {
        if (barDragRef.current === null)
            return;
        barDragRef.current = null;
        setBarDragging(false);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
    }, []);
    // Moving around drops any pending selection so marks can never land on a
    // page that is no longer in view.
    const goPage = useCallback((next) => {
        clearSelectionState();
        scrollPageIntoView(next);
    }, [clearSelectionState, scrollPageIntoView]);
    // Dismiss the selection toolbar when the user taps somewhere that clearly
    // abandons the selection (WPS-style: the floating popup lives only while the
    // selection is active). Clicks INSIDE a PDF page keep the selection — the
    // user may be about to extend or refine the pick, and the browser owns the
    // re-selection; the native highlight staying visible is what makes precise
    // word-level picks feel free instead of "sticky". Clicks inside the bar / the
    // AI dialog are ignored entirely (they act on the snapshot of the selection).
    useEffect(() => {
        if (quote === null)
            return;
        const onPointerDown = (event) => {
            const target = event.target;
            if (target instanceof Element) {
                if (target.closest('[data-sel-bar]') !== null)
                    return;
                if (target.closest('[data-ai-overlay]') !== null)
                    return;
                if (target.closest('[data-glossary-overlay]') !== null)
                    return;
                if (target.closest('[data-page]') !== null)
                    return;
            }
            clearSelectionState();
        };
        document.addEventListener('pointerdown', onPointerDown);
        return () => document.removeEventListener('pointerdown', onPointerDown);
    }, [quote, clearSelectionState]);
    const doExport = useCallback(async () => {
        if (exporting)
            return;
        setExporting(true);
        try {
            const result = await store.exportNotes();
            if (!result.ok && state.annotationsError !== null)
                setError(state.annotationsError);
        }
        finally {
            setExporting(false);
        }
    }, [exporting, store, state.annotationsError]);
    // Fallback for selections whose DOM edges carry no data-page (the drag ended
    // on a page gutter or between lazy-loaded slots): pick every page whose
    // canvas the selection rect overlaps and compute the geometry from the
    // spans it touches, so the toolbar still appears for boundary drags.
    const fallbackGeometriesForRect = useCallback((r) => {
        const out = [];
        for (const [page, handle] of handlesRef.current) {
            const lr = handle.canvas.getBoundingClientRect();
            const overlapW = Math.min(r.right, lr.right) - Math.max(r.left, lr.left);
            const overlapH = Math.min(r.bottom, lr.bottom) - Math.max(r.top, lr.top);
            if (overlapW <= 0 || overlapH <= 0)
                continue;
            const spans = Array.from(handle.textLayer.querySelectorAll('span'));
            const selected = [];
            for (let index = 0; index < spans.length; index += 1) {
                const spanRect = spans[index].getBoundingClientRect();
                const sw = Math.min(r.right, spanRect.right) - Math.max(r.left, spanRect.left);
                const sh = Math.min(r.bottom, spanRect.bottom) - Math.max(r.top, spanRect.top);
                if (sw > 0 && sh > 0)
                    selected.push(index);
            }
            if (selected.length === 0)
                continue;
            const first = selected[0];
            const last = selected[selected.length - 1];
            const pageRect = handle.canvas.getBoundingClientRect();
            const geo = geometryForSpanRange(spans, first, 0, spans[first].textContent?.length ?? 1, last, spans[last].textContent?.length ?? 0, spans[last].textContent?.length ?? 0, { left: pageRect.left, top: pageRect.top }, handle.viewport);
            if (geo !== null)
                out.push({ page, ...geo });
        }
        return out;
    }, []);
    const onMouseUp = useCallback(() => {
        // In drag-box mode the mouse gestures belong to the box, not the selection.
        if (boxSelecting || boxDrag !== null)
            return;
        const selection = window.getSelection();
        const text = selection === null ? '' : selection.toString().trim();
        // Capture the range and its screen rect BEFORE doing anything with it.
        let rect = null;
        let selRange = null;
        if (selection !== null && selection.rangeCount > 0) {
            selRange = selection.getRangeAt(0);
            rect = selRange.getBoundingClientRect();
        }
        // Deliberately KEEP the native selection: the browser's real highlight
        // stays visible so the user can see exactly which glyphs were picked.
        // Clearing it here made precise selections feel "sticky" (the blue band
        // vanished and only the full-span highlight bar remained, so a word-level
        // pick looked like a whole-line pick). It is removed on a later action or
        // when the toolbar is dismissed.
        if (text === '' || selRange === null) {
            window.getSelection()?.removeAllRanges();
            return;
        }
        // Split the range across every page whose text layer it touches: each page
        // contributes its own PDF-space geometry and page-local quote.
        let geometries = splitSelection(selRange, (page) => handlesRef.current.get(page)?.textLayer, (page) => {
            const handle = handlesRef.current.get(page);
            if (handle === undefined)
                return { left: 0, top: 0 };
            const pageRect = handle.canvas.getBoundingClientRect();
            return { left: pageRect.left, top: pageRect.top };
        }, (page) => {
            const handle = handlesRef.current.get(page);
            return handle !== undefined ? handle.viewport : { width: 0, height: 0, scale: 1 };
        });
        // Robustness fallback: dragging to a page boundary (e.g. exactly at the end
        // of a page) can leave a selection edge on the empty gutter or the next
        // slot, where no `data-page` ancestor exists — the split then finds no
        // geometry and the toolbar never appears. Re-resolve the pages from the
        // selection's own bounding rect and compute against each overlapping page.
        if (geometries.length === 0 && rect !== null && rect.width > 0 && rect.height > 0) {
            geometries = fallbackGeometriesForRect(rect);
        }
        if (geometries.length === 0)
            return;
        // Always show the toolbar. If the selection overlaps an existing mark, the
        // toolbar offers "remove" instead of "add" — WPS/知云 style: 划取 → 选择 → 消除.
        setQuote(text);
        setGeomPages(geometries);
        setComment('');
        setAnchoring(false);
        setBarCollapsed(false);
        if (rect !== null && rect.width > 0) {
            // Keep the toolbar inside the viewport (rough width/height estimate).
            const barW = 460;
            const barH = 56;
            const left = Math.min(Math.max(rect.left + rect.width / 2, barW / 2 + 8), Math.max(window.innerWidth - barW / 2 - 8, barW / 2 + 8));
            const top = Math.max(rect.top, barH + 8);
            setSelAnchor({ top, left });
        }
        else {
            setSelAnchor(null);
        }
        store.setSelection(text, geometries[0]?.page ?? currentRef.current);
    }, [store, boxSelecting, boxDrag]);
    // Write one annotation per involved page (highlight/underline), carrying
    // each page's own quote slice; written in one pass so the PDF reloads once.
    const writeMarks = async (kind, color) => {
        if (geomPages.length === 0)
            return;
        setSaving(true);
        await store.addAnnotations(geomPages.map((geometry) => ({
            page: geometry.page,
            kind,
            rect: geometry.rect,
            quadpoints: geometry.quadpoints,
            color: kind === 'highlight' ? color : undefined,
            quote: geometry.quote,
        })));
        setSaving(false);
        clearSelectionState();
    };
    const mark = async (kind, color) => {
        if (quote === null || geomPages.length === 0)
            return;
        // Optimistic paint: one overlay on each involved page; the canvas repaint
        // after the PDF write becomes the authoritative render and drops them.
        const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        setPendingMarks((prev) => [
            ...prev,
            ...geomPages.map((geometry) => ({ key: `${geometry.page}-${stamp}`, page: geometry.page, kind, rect: geometry.rect, color: color ?? DEFAULT_HIGHLIGHT })),
        ]);
        await writeMarks(kind, color);
    };
    const saveComment = async () => {
        if (quote === null || comment.trim() === '')
            return;
        const start = geomPages[0];
        if (start === undefined)
            return;
        setSaving(true);
        // Comments anchor to the starting page only (one comment per passage).
        await store.addAnnotation({ page: start.page, kind: 'comment', rect: start.rect, comment: comment.trim() });
        setSaving(false);
        clearSelectionState();
    };
    // Does the current selection overlap an existing mark on any of its pages?
    const matchedHighlight = geomPages.some((geometry) => state.annotations.some((item) => item.page === geometry.page && item.kind === 'highlight' && rectMatches(item.rect, geometry.rect)));
    const matchedUnderline = geomPages.some((geometry) => state.annotations.some((item) => item.page === geometry.page && item.kind === 'underline' && rectMatches(item.rect, geometry.rect)));
    const removeMark = async (kind) => {
        if (geomPages.length === 0)
            return;
        const matches = state.annotations.filter((annotation) => annotation.kind === kind && geomPages.some((geometry) => geometry.page === annotation.page && rectMatches(annotation.rect, geometry.rect)));
        if (matches.length === 0)
            return;
        setSaving(true);
        await store.removeAnnotations(matches.map((item) => item.id));
        setSaving(false);
        clearSelectionState();
    };
    // Delete/Backspace removes the selected mark (classic reader shortcut).
    useEffect(() => {
        if (quote === null)
            return;
        const onKey = (event) => {
            if (event.key !== 'Delete' && event.key !== 'Backspace')
                return;
            if (matchedHighlight && matchedUnderline) {
                void removeMark('highlight');
                void removeMark('underline');
            }
            else if (matchedHighlight) {
                void removeMark('highlight');
            }
            else if (matchedUnderline) {
                void removeMark('underline');
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [quote, matchedHighlight, matchedUnderline, geomPages, state.annotations, removeMark]);
    if (error !== null) {
        return _jsxs("div", { className: css.stageEmpty, children: [t('stage.error'), '\u2002', error] });
    }
    if (loading || doc === null) {
        return _jsx("div", { className: css.stageEmpty, children: t('stage.loading') });
    }
    // Every page is a slot; unarmed pages keep a measured placeholder so the
    // continuous scrollbar is stable while only near-viewport pages paint.
    void armedTick;
    const pages = [];
    for (let page = 1; page <= pageCount; page += 1) {
        const pageAnnotations = state.annotations.filter((annotation) => annotation.page === page);
        const pageMarks = pendingMarks.filter((mark) => mark.page === page);
        pages.push(_jsx(PdfPage, { page: page, doc: doc, scale: effectiveScale, docVersion: state.docVersion, comments: pageAnnotations, pendingMarks: pageMarks, armed: armedRef.current.has(page), fallbackSize: basePageSize, onRegister: handleRegister, onUnregister: handleUnregister, onOpenComment: handleOpenComment, onRendered: handleRendered, boxOverlay: boxDrag !== null && boxDrag.page === page
                ? { x: Math.min(boxDrag.x0, boxDrag.x1), y: Math.min(boxDrag.y0, boxDrag.y1), width: Math.abs(boxDrag.x1 - boxDrag.x0), height: Math.abs(boxDrag.y1 - boxDrag.y0) }
                : null }, page));
    }
    return (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.stageBar, children: [_jsx("button", { type: "button", className: css.pageBtn, disabled: current <= 1, onClick: () => goPage(Math.max(1, current - 1)), children: t('stage.prev') }), _jsx("span", { children: fill(t('stage.page'), { current, total: pageCount }) }), _jsx("button", { type: "button", className: css.pageBtn, disabled: current >= pageCount, onClick: () => goPage(Math.min(pageCount, current + 1)), children: t('stage.next') }), _jsx("span", { className: css.stageSpacer }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => { setZoomMode('manual'); setZoom((z) => Math.max(ZOOM_MIN, z - ZOOM_STEP)); }, children: "-" }), _jsxs("span", { className: css.zoomValue, children: [Math.round(effectiveScale * 100), "%"] }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => { setZoomMode('manual'); setZoom((z) => Math.min(ZOOM_MAX, z + ZOOM_STEP)); }, children: "+" }), _jsx("button", { type: "button", className: `${css.pageBtn} ${zoomMode === 'fit' ? css.pageBtnActive : ''}`, onClick: () => setZoomMode('fit'), children: t('stage.fit') }), _jsx("span", { className: css.stageSpacer }), _jsx("button", { type: "button", className: `${css.pageBtn} ${outlineOpen ? css.pageBtnActive : ''}`, onClick: () => { setOutlineOpen((v) => !v); setSearchOpen(false); setRefsOpen(false); }, children: t('outline.title') }), _jsx("button", { type: "button", className: `${css.pageBtn} ${searchOpen ? css.pageBtnActive : ''}`, onClick: () => { setSearchOpen((v) => !v); setOutlineOpen(false); setRefsOpen(false); }, children: t('search.title') }), _jsx("button", { type: "button", className: `${css.pageBtn} ${refsOpen ? css.pageBtnActive : ''}`, onClick: () => { setRefsOpen((v) => !v); setOutlineOpen(false); setSearchOpen(false); }, title: t('refs.titleHint'), children: t('refs.title') }), _jsx("button", { type: "button", className: css.pageBtn, onClick: onOpenAi, children: t('ai.title') }), onFindSimilar !== undefined && (_jsx("button", { type: "button", className: css.pageBtn, onClick: onFindSimilar, title: t('recommend.similarHint'), children: t('recommend.similar') })), _jsx("button", { type: "button", className: `${css.pageBtn} ${boxSelecting ? css.pageBtnActive : ''}`, onClick: toggleBoxSelecting, title: t('ocr.boxTitle'), children: t('ocr.box') }), boxSelecting && _jsx("span", { className: css.ocrBoxHint, children: t('ocr.boxHint') }), _jsx("button", { type: "button", className: css.pageBtn, disabled: exporting, onClick: () => void doExport(), children: exporting ? t('note.saving') : t('note.export') })] }), _jsxs("div", { className: `${css.stageBody} ${boxSelecting ? css.stageBodySelecting : ''}`, ref: stageBodyRef, onMouseUp: onMouseUp, onPointerDown: onBoxPointerDown, onPointerMove: onBoxPointerMove, onPointerUp: onBoxPointerUp, onPointerCancel: onBoxPointerUp, children: [pages, quote !== null && geomPages.length > 0 && (_jsx("div", { "data-sel-bar": "", className: `${css.selectionBar} ${barDragging ? css.selectionBarDragging : ''}`, style: selAnchor !== null ? { top: selAnchor.top, left: selAnchor.left } : { top: '20%', left: '50%' }, onPointerDown: startBarDrag, onPointerMove: moveBarDrag, onPointerUp: endBarDrag, onPointerCancel: endBarDrag, children: barCollapsed
                            ? (_jsxs("button", { type: "button", className: css.selBtnGhost, onClick: () => setBarCollapsed(false), children: [_jsx("span", { className: css.selQuote, children: quote }), _jsx("span", { className: css.selExpand, children: '···' })] }))
                            : !anchoring
                                ? (matchedHighlight || matchedUnderline)
                                    ? (
                                    // Already marked: offer removal (划取 → 选择 → 消除).
                                    _jsxs(_Fragment, { children: [_jsx("span", { className: css.selQuote, children: quote }), _jsx("button", { type: "button", className: css.selBtnGhost, title: t('mark.copy'), onClick: () => void copyQuote(), children: copied ? t('mark.copied') : t('mark.copy') }), matchedHighlight && (_jsx("button", { type: "button", className: css.selBtnDanger, disabled: saving, onClick: () => void removeMark('highlight'), children: t('mark.highlightOff') })), matchedUnderline && (_jsx("button", { type: "button", className: css.selBtnDanger, disabled: saving, onClick: () => void removeMark('underline'), children: t('mark.underlineOff') })), _jsx("span", { className: css.selDivider }), _jsx("button", { type: "button", className: css.selToolBtn, disabled: saving, title: t('mark.comment'), onClick: () => setAnchoring(true), children: _jsx("span", { className: css.commentGlyph, children: '“…”' }) }), _jsx("button", { type: "button", className: css.selToolBtn, title: t('ai.title'), onClick: onOpenAi, children: _jsx("span", { className: css.aiGlyph, children: 'AI' }) }), _jsx("button", { type: "button", className: css.selToolBtn, title: t('glossary.title'), onClick: () => setGlossaryOpen(true), children: _jsx("span", { className: css.termGlyph, children: '术' }) }), _jsx("button", { type: "button", className: css.selToolBtn, title: t('ocr.formula'), onClick: () => requestSelectionOcr('formula'), children: _jsx("span", { className: css.ocrGlyph, children: 'ƒ' }) }), _jsx("button", { type: "button", className: css.selToolBtn, title: t('ocr.content'), onClick: () => requestSelectionOcr('content'), children: _jsx("span", { className: css.ocrGlyph, children: 'Md' }) }), _jsx("span", { className: css.selDivider }), _jsx("button", { type: "button", className: css.selBtnGhost, onClick: clearSelectionState, children: t('note.cancel') }), _jsx("button", { type: "button", className: css.selBtnGhost, onClick: () => setBarCollapsed(true), children: '-' })] }))
                                    : (_jsxs(_Fragment, { children: [_jsx("span", { className: css.selQuote, children: quote }), _jsx("button", { type: "button", className: css.selBtnGhost, title: t('mark.copy'), onClick: () => void copyQuote(), children: copied ? t('mark.copied') : t('mark.copy') }), HIGHLIGHT_COLORS.map((color) => (_jsx("button", { type: "button", className: css.hlColor, style: { background: color }, disabled: saving, title: t('mark.highlight'), onClick: () => void mark('highlight', color) }, color))), _jsx("span", { className: css.selDivider }), _jsx("button", { type: "button", className: css.selToolBtn, disabled: saving, title: t('mark.underline'), onClick: () => void mark('underline'), children: _jsx("span", { className: css.underlineGlyph, children: 'U' }) }), _jsx("button", { type: "button", className: css.selToolBtn, disabled: saving, title: t('mark.comment'), onClick: () => setAnchoring(true), children: _jsx("span", { className: css.commentGlyph, children: '“…”' }) }), _jsx("button", { type: "button", className: css.selToolBtn, title: t('ai.title'), onClick: onOpenAi, children: _jsx("span", { className: css.aiGlyph, children: 'AI' }) }), _jsx("button", { type: "button", className: css.selToolBtn, title: t('glossary.title'), onClick: () => setGlossaryOpen(true), children: _jsx("span", { className: css.termGlyph, children: '术' }) }), _jsx("button", { type: "button", className: css.selToolBtn, title: t('ocr.formula'), onClick: () => requestSelectionOcr('formula'), children: _jsx("span", { className: css.ocrGlyph, children: 'ƒ' }) }), _jsx("button", { type: "button", className: css.selToolBtn, title: t('ocr.content'), onClick: () => requestSelectionOcr('content'), children: _jsx("span", { className: css.ocrGlyph, children: 'Md' }) }), _jsx("span", { className: css.selDivider }), _jsx("button", { type: "button", className: css.selBtnGhost, onClick: clearSelectionState, children: t('note.cancel') }), _jsx("button", { type: "button", className: css.selBtnGhost, onClick: () => setBarCollapsed(true), children: '-' })] }))
                                : (_jsxs(_Fragment, { children: [_jsx("textarea", { className: css.annotInput, value: comment, autoFocus: true, onChange: (event) => setComment(event.target.value), placeholder: t('note.placeholder') }), _jsx("button", { type: "button", className: css.selBtn, disabled: saving || comment.trim() === '', onClick: () => void saveComment(), children: saving ? t('note.saving') : t('note.save') }), _jsx("button", { type: "button", className: css.selBtnGhost, onClick: clearSelectionState, children: t('note.cancel') })] })) }))] }), outlineOpen && doc !== null && (_jsx(OutlinePanel, { store: store, doc: doc, onClose: () => setOutlineOpen(false) })), searchOpen && (_jsx(SearchPanel, { store: store, totalPages: pageCount, onClose: () => setSearchOpen(false) })), refsOpen && (_jsx(ReferencesPanel, { store: store, pdf: path ?? '', onClose: () => setRefsOpen(false) })), ocrOpen && (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
                    setOcrOpen(false); }, children: _jsxs("div", { className: `${css.aiDialog} ${ocrDialogSizing.fullscreen ? css.aiDialogFullscreen : ''}`, ref: ocrDialogSizing.dialogRef, style: ocrDialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...ocrDialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('ocr.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: ocrDialogSizing.toggleFullscreen, title: ocrDialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: ocrDialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: () => setOcrOpen(false), children: t('ai.close') })] })] }), _jsxs("div", { className: css.aiBar, children: [_jsxs("select", { className: css.aiSelect, value: ocrTask, onChange: (event) => setOcrTask(event.target.value), children: [_jsx("option", { value: "formula", children: t('ocr.taskFormula') }), _jsx("option", { value: "content", children: t('ocr.taskContent') }), _jsx("option", { value: "table", children: t('ocr.taskTable') })] }), _jsx("select", { className: css.aiSelect, value: ocrModel, onChange: (event) => setOcrModel(event.target.value), children: OCR_MODELS.map((model) => (_jsx("option", { value: model, children: model }, model))) }), _jsx("button", { type: "button", className: css.aiRunBtn, disabled: ocrLoading || ocrImage === null, onClick: () => { if (ocrImage !== null)
                                        void runOcr(ocrImage, ocrTask, ocrModel); }, children: ocrLoading ? t('ocr.running') : t('ocr.run') })] }), ocrImage !== null && (_jsx("div", { className: css.ocrPreview, children: _jsx("img", { src: ocrImage, alt: t('ocr.previewAlt') }) })), ocrResult !== '' && (_jsxs("div", { className: css.ocrResult, children: [_jsxs("div", { className: css.ocrResultHead, children: [_jsx("span", { children: t('ocr.result') }), _jsx("button", { type: "button", className: css.aiCopyBtn, onClick: copyOcr, children: ocrCopied ? t('ai.copied') : t('ocr.copySource') }), ocrTask === 'table' && ocrCsv !== '' && (_jsx("button", { type: "button", className: css.aiCopyBtn, onClick: copyOcrCsv, children: t('ocr.copyCsv') }))] }), _jsx("div", { className: css.ocrResultBody, children: _jsx(Suspense, { fallback: null, children: _jsx(MarkdownRenderer, { markdown: ocrResult }) }) }), _jsx("div", { className: css.aiMdHint, children: t('ocr.disclaimer') })] })), ocrError !== null && _jsx("div", { className: css.aiError, children: ocrError }), _jsx("div", { className: css.aiResize, ...ocrDialogSizing.resizeHandleProps })] }) })), activeComment !== null && (_jsx("div", { className: css.commentOverlay, onClick: () => setActiveComment(null), children: _jsxs("div", { className: css.commentPop, onClick: (event) => event.stopPropagation(), children: [_jsxs("div", { className: css.commentPopHeader, children: [_jsxs("span", { children: [t('mark.comment'), " \u00B7 P", activeComment.page] }), _jsx("button", { type: "button", className: css.aiClose, onClick: () => setActiveComment(null), children: t('ai.close') })] }), _jsx("textarea", { className: css.annotInput, value: commentDraft, autoFocus: true, onChange: (event) => setCommentDraft(event.target.value), placeholder: t('note.placeholder') }), _jsxs("div", { className: css.commentPopActions, children: [_jsx("button", { type: "button", className: css.selBtn, disabled: commentDraft.trim() === '', onClick: () => { void store.updateAnnotation(activeComment.id, commentDraft.trim()); setActiveComment(null); }, children: t('note.save') }), _jsx("button", { type: "button", className: css.noteDelete, onClick: () => { void store.removeAnnotation(activeComment.id); setActiveComment(null); }, children: t('note.delete') })] })] }) })), glossaryOpen && quote !== null && (_jsx(GlossaryPopup, { root: root, selection: quote, onClose: () => setGlossaryOpen(false) }))] }));
}
