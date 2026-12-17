/**
 * Reader floating view: header + resizable library tree + PDF stage inside one
 * overlay. The AI assistant is a popup dialog so the PDF stage keeps the space.
 * ESC closes the AI dialog first, then the view.
 * @module dsh-reader/client/components/ReaderView
 */

import { Suspense, lazy, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { LibraryStore, OpenController } from '../store.ts'
import { fill, t } from '../locales.ts'
import { SuggestBar } from './SuggestBar.tsx'
import type { PaperSuggestion } from '../../core/research-suggest.ts'
import type { ResearchStance } from '../../core/research-map.ts'
import { ReaderApi } from '../api.ts'
import { aggregateReadtime, dayKey } from '../../core/readtime.ts'
import { createReadtimeTracker } from '../reading-time.ts'
import type { AiPanelMode } from '../ai-sidebar-mode.ts'
import { clampTreeWidth, readStoredTreeWidth } from '../tree-width.ts'
import css from '../styles/reader.module.css'
import { LibraryTree } from './LibraryTree.tsx'
import { LibrarySearch } from './LibrarySearch.tsx'
import { RebuildButton } from './RebuildButton.tsx'
import { recommendRunner } from '../recommend-runner.ts'
import { askRunner } from '../ask-runner.ts'
import { nextTheme, readStoredTheme, setStoredTheme, type ReaderTheme } from '../theme.ts'

// Panels the reader only reaches by asking for them are split out of the first
// load. The standalone UI — what a remote phone actually hits — turns each of
// these into its own chunk, so "open the reader and read a paper" no longer
// parses the compare view, the citation graph, the glossary, or markdown-it and
// KaTeX (which the AI sidebar drags in). Measured on a 4x-throttled CPU, that
// first load was ~1.4 MB of JavaScript and ~2 s to first paint.
//
// The dsh plugin half bundles to a single CJS closure whose `require` table
// only knows the react family, so `tsdown.build.config.ts` sets
// `inlineDynamicImports` for that target: same behaviour as before, no chunk
// references that would throw at load time.
const AiSidebar = lazy(() => import('./AiSidebar.tsx').then((m) => ({ default: m.AiSidebar })))
const PdfStage = lazy(() => import('./PdfStage.tsx').then((m) => ({ default: m.PdfStage })))
const MarkdownStage = lazy(() => import('./MarkdownStage.tsx').then((m) => ({ default: m.MarkdownStage })))
const RecommendPanel = lazy(() => import('./RecommendPanel.tsx').then((m) => ({ default: m.RecommendPanel })))
const ComparePanel = lazy(() => import('./ComparePanel.tsx').then((m) => ({ default: m.ComparePanel })))
const KnowledgePanel = lazy(() => import('./KnowledgePanel.tsx').then((m) => ({ default: m.KnowledgePanel })))
const GlossaryPanel = lazy(() => import('./GlossaryPanel.tsx').then((m) => ({ default: m.GlossaryPanel })))
const CitationGraphPanel = lazy(() => import('./CitationGraphPanel.tsx').then((m) => ({ default: m.CitationGraphPanel })))
const BacklogPanel = lazy(() => import('./BacklogPanel.tsx').then((m) => ({ default: m.BacklogPanel })))
const NotesOverviewPanel = lazy(() => import('./NotesOverviewPanel.tsx').then((m) => ({ default: m.NotesOverviewPanel })))
/** How long "Later" hides one suggestion before it may resurface. */
const SUGGEST_SNOOZE_MS = 30 * 60 * 1000

const StatsPanel = lazy(() => import('./StatsPanel.tsx').then((m) => ({ default: m.StatsPanel })))
const ResearchMapPanel = lazy(() => import('./ResearchMapPanel.tsx').then((m) => ({ default: m.ResearchMapPanel })))

/** Lowercased extension of a rel path ('' when none). */
function extOfRel(rel: string): string {
  const base = rel.split('/').pop() ?? rel
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/** Turn an opened file's display name into a searchable article title. */
function titleFromName(name: string): string {
  return name.replace(/\.(pdf|md)$/i, '').replace(/[-_]+/g, ' ').trim()
}

export interface ReaderViewProps {
  store: LibraryStore
  controller: OpenController
}

/** Tree-width persistence key: stores the user's INTENT, clamped at render time. */
const TREE_KEY = 'dsh.reader.treeWidth'

/** Collapsed-state persistence key; the collapsed rail keeps a fixed width. */
const TREE_COLLAPSED_KEY = 'dsh.reader.treeCollapsed'

/** AI panel layout-mode persistence key ('drawer' | 'dialog'). */
const AI_MODE_KEY = 'dsh.reader.aiPanelMode'

function loadTreeCollapsed(): boolean {
  return localStorage.getItem(TREE_COLLAPSED_KEY) === '1'
}

/** The floating reader surface. */
export function ReaderView({ store, controller }: ReaderViewProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [aiOpen, setAiOpen] = useState(false)
  // AI panel layout mode: drawer (default, docked beside the PDF) or the
  // classic centered dialog. Persisted per browser.
  const [aiMode, setAiMode] = useState<AiPanelMode>(() => {
    try {
      const stored = localStorage.getItem(AI_MODE_KEY)
      if (stored === 'dialog' || stored === 'drawer') return stored
    } catch { /* default below */ }
    return 'drawer'
  })
  const changeAiMode = useCallback((next: AiPanelMode): void => {
    setAiMode(next)
    try { localStorage.setItem(AI_MODE_KEY, next) } catch { /* best-effort */ }
  }, [])
  // Opening the AI panel (from the toolbar or the selection toolbar) also
  // expands a collapsed drawer — the user asked for it, so show it.
  const openAi = useCallback((): void => {
    setAiOpen(true)
    setAiEverOpened(true)
  }, [])
  // Read once at mount: `mountReader` has already applied this preference to the
  // document, so the button only mirrors it and writes the next value on click.
  const [theme, setTheme] = useState<ReaderTheme>(() => readStoredTheme())
  // The AI sidebar stays mounted once it has been opened (its composer keeps
  // typing state across closes), but it must not be part of the first load:
  // behind it sit markdown-it and KaTeX. Latched on first open, never cleared.
  const [aiEverOpened, setAiEverOpened] = useState(false)
  const [recommendOpen, setRecommendOpen] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)
  const [statsOpen, setStatsOpen] = useState(false)
  const [mapOpen, setMapOpen] = useState(false)
  // The suggestion strip: at most one paper at a time, never a queue.
  const [suggestion, setSuggestion] = useState<PaperSuggestion | null>(null)
  const [suggestBusy, setSuggestBusy] = useState(false)
  const suggestSnoozed = useRef<Record<string, number>>({})

  /** Ask for a suggestion about one paper (never writes the map). */
  const askSuggestion = useCallback(async (rel: string, model?: { provider: string; id: string }): Promise<void> => {
    const state = store.getSnapshot()
    if (state.root === '' || rel === '') return
    const snoozedUntil = suggestSnoozed.current[rel] ?? 0
    if (Date.now() < snoozedUntil) return
    const result = await new ReaderApi().researchSuggest(state.root, rel, model === undefined
      ? {}
      : { provider: model.provider, model: model.id })
    if (result.ok && result.value.suggestion !== null && result.value.suggestion.suggestions.length > 0) {
      setSuggestion(result.value.suggestion)
    }
  }, [store])

  /** Accept a proposal: tag the paper, then tell the host the feature earned it. */
  const acceptSuggestion = useCallback(async (questionId: string, stance: ResearchStance): Promise<void> => {
    const current = suggestion
    if (current === null) return
    const state = store.getSnapshot()
    if (state.root === '') return
    setSuggestBusy(true)
    try {
      const api = new ReaderApi()
      await api.researchMapTag(state.root, current.rel, questionId, stance)
      await api.researchSuggestRecord(state.root, current.rel, true)
      setSuggestion(null)
    } finally {
      setSuggestBusy(false)
    }
  }, [suggestion, store])

  // Automatic trigger (conservative posture): when the OPEN paper becomes
  // "finished", offer a suggestion. Watching the store covers every path that can
  // set the status (tree menu, backlog panel, toolbar) instead of hooking one
  // button.
  const lastFinishedRef = useRef<string | null>(null)
  useEffect(() => {
    const snapshot = store.getSnapshot()
    const rel = snapshot.selected
    if (rel === null || snapshot.root === '') return
    const status = snapshot.progresses[rel]?.status
    if (status !== 'done') {
      if (lastFinishedRef.current === rel) lastFinishedRef.current = null
      return
    }
    if (lastFinishedRef.current === rel) return // already offered for this paper
    lastFinishedRef.current = rel
    void askSuggestion(rel)
  }, [store, state.selected, state.progresses, askSuggestion])


  /** "None of these": stop asking about this paper (and grow the silence streak). */
  const rejectSuggestion = useCallback(async (): Promise<void> => {
    const current = suggestion
    setSuggestion(null)
    if (current === null) return
    const state = store.getSnapshot()
    if (state.root === '') return
    await new ReaderApi().researchSuggestRecord(state.root, current.rel, false)
  }, [suggestion, store])
  const [similarSeed, setSimilarSeed] = useState<{ title: string; mode: 'search' | 'precise'; token: number } | undefined>(undefined)
  const [compareOpen, setCompareOpen] = useState(false)
  const [knowledgeOpen, setKnowledgeOpen] = useState(false)
  const [glossaryOpen, setGlossaryOpen] = useState(false)
  const [citationsOpen, setCitationsOpen] = useState(false)
  const [backlogOpen, setBacklogOpen] = useState(false)
  const [todayMinutes, setTodayMinutes] = useState(0)
  // Background searches AND downloads stay alive with no panel attached; the
  // toolbar keeps both visible, because “working in the background” that nobody
  // can see is indistinguishable from “nothing happened”.
  const runnerState = useSyncExternalStore(recommendRunner.subscribe, recommendRunner.getSnapshot)
  // AI generations run on the host too, and closing the AI panel is how a user
  // ends up with one they cannot see — so it belongs in the same badge.
  useSyncExternalStore(askRunner.subscribe, askRunner.getVersion)
  const generating = askRunner.runningCount()
  const backendBadge = [
    runnerState.count > 0 ? fill(t('recommend.bgRunning'), { n: runnerState.count }) : '',
    Object.keys(runnerState.downloading).length > 0
      ? fill(t('recommend.bgDownloading'), { n: Object.keys(runnerState.downloading).length })
      : '',
    generating > 0 ? fill(t('ai.bgGenerating'), { n: generating }) : '',
  ].filter((part) => part !== '').join(' · ')
  const [treeWidth, setTreeWidth] = useState(() => readStoredTreeWidth(localStorage.getItem(TREE_KEY)))
  const [treeCollapsed, setTreeCollapsed] = useState(loadTreeCollapsed)
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === 'undefined' ? 1200 : window.innerWidth))
  const draggingRef = useRef(false)

  /**
   * Track the viewport width so the tree stays proportional on every device: a
   * stored 520px column is fine at 1920px and oversized at 800px, and display
   * scaling (100% vs 125%) moves the viewport in CSS pixels. Fires on resize,
   * browser zoom and display-scaling changes alike.
   */
  useEffect(() => {
    const sync = (): void => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', sync)
    window.visualViewport?.addEventListener('resize', sync)
    return () => {
      window.removeEventListener('resize', sync)
      window.visualViewport?.removeEventListener('resize', sync)
    }
  }, [])

  // Latch the AI sidebar on first open so its chunk (and markdown-it + KaTeX
  // behind it) is fetched then, not during the first paint.
  useEffect(() => {
    if (aiOpen) setAiEverOpened(true)
  }, [aiOpen])

  // Warm the PDF chunk when the browser is idle. Picking a paper is what the
  // reader does next in almost every session, and an idle-time fetch costs the
  // first paint nothing — it just means the code is usually already there when
  // the paper opens. Deferred rather than immediate because on a phone the
  // bandwidth matters more than the head start.
  useEffect(() => {
    // Failure is harmless — the panel imports the chunk again on first use, so
    // swallow it rather than surfacing an unhandled rejection.
    const warm = (): void => { void import('./PdfStage.tsx').catch(() => undefined) }
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(warm, { timeout: 3000 })
      return () => window.cancelIdleCallback(handle)
    }
    const timer = window.setTimeout(warm, 1500)
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // Drawer-mode AI panel handles its own Escape (collapse first, close on
      // the second press) — do not close it from here.
      if (aiOpen && aiMode === 'dialog') setAiOpen(false)
      else if (aiOpen && aiMode === 'drawer') return
      else if (compareOpen) setCompareOpen(false)
      else if (knowledgeOpen) setKnowledgeOpen(false)
      else if (glossaryOpen) setGlossaryOpen(false)
      else if (citationsOpen) setCitationsOpen(false)
      else if (backlogOpen) setBacklogOpen(false)
      else if (recommendOpen) setRecommendOpen(false)
      else if (notesOpen) setNotesOpen(false)
      else if (statsOpen) setStatsOpen(false)
      else if (mapOpen) setMapOpen(false)
      else controller.close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [controller, aiOpen, aiMode, compareOpen, knowledgeOpen, glossaryOpen, citationsOpen, backlogOpen, recommendOpen, notesOpen, statsOpen, mapOpen])

  // A store-level “find similar” request opens the seeded recommend panel.
  // `token` is what makes a SECOND request while the panel is already open take
  // effect: React keeps the mounted RecommendPanel (its session-seeding state
  // initialiser only runs on mount), so the token doubles as the panel's key.
  useEffect(() => {
    if (state.similarSeed === null) return
    setSimilarSeed({ title: state.similarSeed.title, mode: state.similarSeed.mode, token: Date.now() })
    setRecommendOpen(true)
    setAiOpen(false)
    store.claimSimilarSeed()
  }, [state.similarSeed, store])

  // A store-level “start compare” request opens the compare panel.
  useEffect(() => {
    if (state.compareRequest === null) return
    setCompareOpen(true)
    setAiOpen(false)
    setRecommendOpen(false)
    setNotesOpen(false)
    setStatsOpen(false)
    setMapOpen(false)
    store.claimCompareRequest()
  }, [state.compareRequest, store])

  // Reading-time tracking (features G + H). Policy confirmed with the user:
  // only "active + visible" dwell counts — the reader view is open AND the
  // window has focus. Page turns do not restart the clock, any interaction in
  // the reader counts, and the time attributes to the currently open document
  // (dialogs still belong to it). Accrued ms is flushed to the host every 15s
  // and on document switch / unmount.
  useEffect(() => {
    const tracker = createReadtimeTracker()
    const api = new ReaderApi()
    const root = state.root
    const rel = state.selected
    const isActive = (): boolean => document.hasFocus() && !document.hidden
    const applyActive = (): void => {
      tracker.setActive(isActive() && rel !== null, Date.now())
    }
    // Attribute time to the currently open document BEFORE any clock starts:
    // createReadtimeTracker diverges ('setRel' drives the attribution, accrual
    // is a no-op while the tracker's own rel is null), so forgetting this call
    // makes active+visible dwell accrue into nothing (the "stats never count"
    // bug). The root/rel snapshots change together with the effect deps, so a
    // document switch tears this tracker down (final flush) and an new one
    // re-runs here with the new rel.
    tracker.setRel(rel, Date.now())
    applyActive()
    const flush = (): void => {
      const now = Date.now()
      tracker.tick(now)
      if (root === '' || rel === null) return
      const accrued = tracker.collect(now)
      void (async () => {
        for (const [fileRel, ms] of Object.entries(accrued)) {
          if (ms < 1000) continue
          await api.addReadtime(root, fileRel, dayKey(now), ms)
        }
      })()
    }
    const onFocusIn = (): void => applyActive()
    const onFocusOut = (): void => applyActive()
    const onVisibility = (): void => applyActive()
    window.addEventListener('focus', onFocusIn)
    window.addEventListener('blur', onFocusOut)
    document.addEventListener('visibilitychange', onVisibility)
    const timer = window.setInterval(flush, 15000)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocusIn)
      window.removeEventListener('blur', onFocusOut)
      document.removeEventListener('visibilitychange', onVisibility)
      flush() // final flush on unmount / document switch
    }
  }, [state.root, state.selected])

  // The "today N minutes" badge (bookmark of the reading pace) polls the
  // readtime store so it reflects the same measure the tracker writes.
  useEffect(() => {
    if (state.root === '') return
    let cancelled = false
    const refresh = async (): Promise<void> => {
      const result = await new ReaderApi().readtimeList(state.root)
      if (!cancelled && result.ok) {
        setTodayMinutes(Math.floor(aggregateReadtime(result.value.records, Date.now()).todayMs / 60_000))
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 30_000)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [state.root])

  const openSimilarForSelected = useCallback((): void => {
    if (state.selected === null) return
    const title = titleFromName(state.selectedName)
    if (title === '') return
    store.requestSimilar(title)
  }, [state.selected, state.selectedName, store])

  const closeRecommend = useCallback((): void => {
    setRecommendOpen(false)
    setSimilarSeed(undefined)
  }, [])

  const toggleTree = useCallback((): void => {
    setTreeCollapsed((prev) => {
      const next = !prev
      localStorage.setItem(TREE_COLLAPSED_KEY, next ? '1' : '0')
      return next
    })
  }, [])

  const startResize = useCallback((event: React.PointerEvent): void => {
    draggingRef.current = true
    const startX = event.clientX
    const startWidth = treeWidth
    // The drag can only reach the viewport-derived ceiling, so the persisted
    // intent is whatever the user actually dragged to. `latest` (not the
    // closure's `treeWidth`) is what gets stored — the memoized callback would
    // otherwise persist the width from BEFORE the drag.
    let latest = clampTreeWidth(startWidth, viewportWidth)
    const onMove = (moveEvent: PointerEvent): void => {
      if (!draggingRef.current) return
      latest = clampTreeWidth(startWidth + (moveEvent.clientX - startX), viewportWidth)
      setTreeWidth(latest)
    }
    const onUp = (): void => {
      draggingRef.current = false
      localStorage.setItem(TREE_KEY, String(latest))
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }, [treeWidth, viewportWidth])

  const renderedTreeWidth = clampTreeWidth(treeWidth, viewportWidth)

  return (
    <div className={css.overlay}>
      <div className={css.panel}>
        <div className={css.header}>
          <span className={css.title}>{t('view.title')}</span>
          <span className={css.subtitle}>{state.root || t('view.pickPdf')}</span>
          <span className={css.readtimeBadge} title={t('backlog.todayHint')}>
            {fill(t('backlog.today'), { n: todayMinutes })}
          </span>
          <button type="button" className={css.treeToggleBtn} onClick={toggleTree}>
            {treeCollapsed ? t('view.showTree') : t('view.hideTree')}
          </button>
          <button
            type="button"
            className={`${css.treeToggleBtn} ${recommendOpen ? css.pageBtnActive : ''}`}
            /* Closing this panel no longer stops a search — say so where the
               user re-opens it, so background spending stays visible. */
            title={backendBadge !== '' ? t('recommend.bgRunningHint') : t('recommend.title')}
            onClick={() => { setRecommendOpen((v) => !v); setSimilarSeed(undefined); setAiOpen(false) }}
          >
            {backendBadge !== '' ? backendBadge : t('recommend.title')}
          </button>
          <button
            type="button"
            className={`${css.treeToggleBtn} ${state.compareSet.length > 0 ? css.pageBtnActive : ''}`}
            title={t('compare.titleHint')}
            onClick={() => { setCompareOpen((v) => !v); setAiOpen(false); setRecommendOpen(false) }}
          >
            {t('compare.title')}
          </button>
          <button type="button" className={css.treeToggleBtn} title={t('kb.titleHint')} onClick={() => { setKnowledgeOpen((v) => { const next = !v; if (next) { setAiOpen(false); setCompareOpen(false); setRecommendOpen(false); setNotesOpen(false); setStatsOpen(false) } return next }); }}>
            {t('kb.title')}
          </button>
          <button type="button" className={css.treeToggleBtn} title={t('glossary.titleHint')} onClick={() => { setGlossaryOpen((v) => { const next = !v; if (next) { setAiOpen(false); setCompareOpen(false); setKnowledgeOpen(false); setRecommendOpen(false); setNotesOpen(false); setStatsOpen(false) } return next }); }}>
            {t('glossary.title')}
          </button>
          <button type="button" className={css.treeToggleBtn} title={t('cite.titleHint')} onClick={() => { setCitationsOpen((v) => { const next = !v; if (next) { setAiOpen(false); setCompareOpen(false); setKnowledgeOpen(false); setGlossaryOpen(false); setRecommendOpen(false); setNotesOpen(false); setStatsOpen(false) } return next }); }}>
            {t('cite.title')}
          </button>
          <button type="button" className={css.treeToggleBtn} title={t('backlog.titleHint')} onClick={() => { setBacklogOpen((v) => { const next = !v; if (next) { setAiOpen(false); setCompareOpen(false); setKnowledgeOpen(false); setGlossaryOpen(false); setCitationsOpen(false); setRecommendOpen(false); setNotesOpen(false); setStatsOpen(false) } return next }); }}>
            {t('backlog.title')}
          </button>
          <button type="button" className={css.treeToggleBtn} onClick={() => { setNotesOpen((v) => { const next = !v; if (next) { setAiOpen(false); setRecommendOpen(false); setStatsOpen(false) } return next }) }}>
            {t('notes.title')}
          </button>
          <button type="button" className={css.treeToggleBtn} onClick={() => { setStatsOpen((v) => { const next = !v; if (next) { setAiOpen(false); setRecommendOpen(false); setNotesOpen(false); setMapOpen(false) } return next }) }}>
            {t('stats.title')}
          </button>
          <button type="button" className={css.treeToggleBtn} title={t('map.titleHint')} onClick={() => { setMapOpen((v) => { const next = !v; if (next) { setAiOpen(false); setRecommendOpen(false); setNotesOpen(false); setStatsOpen(false) } return next }) }}>
            {t('map.open')}
          </button>
          <button
            type="button"
            className={css.treeToggleBtn}
            title={t('suggest.askNowHint')}
            disabled={state.selected === null}
            onClick={() => { if (state.selected !== null) void askSuggestion(state.selected) }}
          >
            {t('suggest.askNow')}
          </button>
          <button
            type="button"
            className={css.treeToggleBtn}
            title={t('theme.hint')}
            onClick={() => { const next = nextTheme(theme); setTheme(next); setStoredTheme(next) }}
          >
            {t(theme === 'dark' ? 'theme.dark' : theme === 'light' ? 'theme.light' : 'theme.auto')}
          </button>
          {/* Rebuild alignment: states whether lib/ (3080) or web/ (3847) is
              behind src/, and rebuilds exactly the stale side on click. The
              daily autobuild timer covers the same drift, but a 24h window is
              useless while editing the reader. */}
          <RebuildButton />
          <button type="button" className={css.closeBtn} onClick={() => controller.close()}>{t('view.close')}</button>
        </div>
        <div className={css.body}>
          {treeCollapsed ? (
            <button type="button" className={css.treeRail} onClick={toggleTree} title={t('view.showTree')}>
              <span className={css.treeRailLabel}>{t('view.showTree')}</span>
            </button>
          ) : (
            <>
              <div className={css.tree} style={{ width: renderedTreeWidth }}>
                <LibrarySearch store={store} />
                <LibraryTree store={store} />
              </div>
              <div className={css.treeResizer} onPointerDown={startResize} />
            </>
          )}
          <div className={css.stage}>
            {state.selected !== null
              ? extOfRel(state.selected) === 'md'
                ? <Suspense fallback={null}><MarkdownStage store={store} onOpenAi={openAi} /></Suspense>
                : <Suspense fallback={null}><PdfStage store={store} onOpenAi={openAi} onFindSimilar={openSimilarForSelected} /></Suspense>
              : <div className={css.stageEmpty}>{t('view.pickPdf')}</div>}
          </div>
          {/* Drawer mode: the AI panel is a real layout column beside the stage
              (no overlay, the PDF stays readable). Dialog mode renders the
              classic centered modal below instead. */}
          {aiEverOpened && aiMode === 'drawer' && aiOpen && (
            <Suspense fallback={null}>
              <AiSidebar store={store} open={aiOpen} onClose={() => setAiOpen(false)} mode="drawer" onModeChange={changeAiMode} />
            </Suspense>
          )}
        </div>
        {aiEverOpened && aiMode === 'dialog' && (
          <Suspense fallback={null}>
            <AiSidebar store={store} open={aiOpen} onClose={() => setAiOpen(false)} mode="dialog" onModeChange={changeAiMode} />
          </Suspense>
        )}
        {compareOpen && state.compareSet.length > 0 && (
          <Suspense fallback={null}>
            <ComparePanel store={store} onClose={() => setCompareOpen(false)} />
          </Suspense>
        )}
        {recommendOpen && (
          <Suspense fallback={null}>
            <RecommendPanel
              /* Keyed by the seed token: a second “find similar” while the panel
                 is already open must re-seed (and re-run) instead of silently
                 updating a prop the mounted panel never reads again. */
              key={similarSeed === undefined ? 'plain' : `seed-${similarSeed.token}`}
              store={store}
              onClose={closeRecommend}
              seed={similarSeed}
            />
          </Suspense>
        )}
        {knowledgeOpen && <Suspense fallback={null}><KnowledgePanel store={store} onClose={() => setKnowledgeOpen(false)} /></Suspense>}
        {glossaryOpen && <Suspense fallback={null}><GlossaryPanel store={store} onClose={() => setGlossaryOpen(false)} /></Suspense>}
        {citationsOpen && <Suspense fallback={null}><CitationGraphPanel store={store} onClose={() => setCitationsOpen(false)} /></Suspense>}
        {backlogOpen && <Suspense fallback={null}><BacklogPanel store={store} onClose={() => setBacklogOpen(false)} /></Suspense>}
        {notesOpen && <Suspense fallback={null}><NotesOverviewPanel store={store} onClose={() => setNotesOpen(false)} /></Suspense>}
        {statsOpen && <Suspense fallback={null}><StatsPanel store={store} onClose={() => setStatsOpen(false)} /></Suspense>}
        {mapOpen && <Suspense fallback={null}><ResearchMapPanel store={store} onClose={() => setMapOpen(false)} /></Suspense>}
        {suggestion !== null && suggestion.suggestions.length > 0 && (
          <SuggestBar
            suggestion={suggestion}
            busy={suggestBusy}
            onAccept={(questionId, stance) => void acceptSuggestion(questionId, stance)}
            onReject={() => void rejectSuggestion()}
            onLater={() => {
              suggestSnoozed.current[suggestion.rel] = Date.now() + SUGGEST_SNOOZE_MS
              setSuggestion(null)
            }}
          />
        )}
      </div>
    </div>
  )
}