/**
 * “Find papers” panel: enter a research need, the recommender pulls candidates
 * from the configured sources (arXiv + Hugging Face Daily Papers), ranks them
 * with a score + one-line Chinese reason each, and you pick exactly which ones
 * get downloaded into `library/tmp/`. The English search phrases are editable
 * above the sources — when they are present they override the auto-translation,
 * so a manual phrase like “tactile representation learning” can pin down the
 * core sub-topic the automatic translation misses. Sources, arXiv categories,
 * time window, candidate count and the auto-translate toggle are configurable
 * here; “another batch” re-runs with the same config but skips every paper
 * already surfaced. Each candidate shows its score, the AI reason, an online
 * arXiv link, and a per-item download button; the footer downloads every
 * checked candidate at once.
 *
 * Two model-facing knobs sit side by side: the scoring model (grouped by
 * provider, because `deepseek-flash` exists on both the school gateway and the
 * official API) and its thinking intensity when the model exposes one.
 *
 * The panel is a **multi-session scratch pad**: several searches stay parked
 * side by side with their own query, config, model and results, so a search
 * that stalls can be stopped and revisited instead of being overwritten. The
 * session store's rules live in `recommend-sessions.ts`; this file is the view.
 * @module dsh-reader/client/components/RecommendPanel
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import type { DownloadAfter, ModelOption, RecommendConfig, RecommenderCandidate, RecommendPick, RecommendPickResult } from '../../core/types.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'
import { useCollapsible } from '../use-collapsible.ts'
import { coupledModelSelect, groupModelsByProvider, MODEL_KEY_SEP, modelKeyOf, modelLabel, preferredModelKey, providerLabel, splitModelKey } from '../model-select.ts'
import { effortChoices, effortFromChoice, selectedEffortValue, supportsEffort } from '../effort-select.ts'
import {
  activeSession,
  ARXIV_CATEGORIES,
  createSession,
  dismissCandidate,
  normalizeConfig,
  patchSession,
  removeSession,
  renameSession,
  parseSessions,
  POOL_SIZES,
  restoreDismissed,
  SHOW_COUNTS,
  TIME_WINDOW_DAYS,
  serializeSessions,
  sessionTitle,
  setActiveSession,
  upsertSession,
  type RecommendConfigDraft,
  type RecommendSession,
  type RecommendSessionsState,
} from '../recommend-sessions.ts'
import { LookupBox } from './LookupBox.tsx'
import { MarkdownRenderer } from './MarkdownRenderer.tsx'
import { CANDIDATE_EXPORT_FORMATS, exportCandidates, exportFileName, type CandidateExportFormat } from '../../core/recommend-export.ts'
import { SESSIONS_SAVE_DEBOUNCE_MS, loadStoredSessions, writeStoredSessions } from '../recommend-store.ts'
import { downloadKey, recommendRunner, type RecommendRunnerSink } from '../recommend-runner.ts'

/** Verdict → badge style, kept next to the labels it renders. */
const VERDICT_CLASS = {
  high: css.recommendVerdictHigh,
  medium: css.recommendVerdictMedium,
  low: css.recommendVerdictLow,
} as const

/** Locale key per offered time window (the values themselves live in the store). */
const TIME_WINDOW_LABELS = {
  7: 'recommend.days7',
  30: 'recommend.days30',
  90: 'recommend.days90',
  365: 'recommend.days365',
  0: 'recommend.daysAny',
} as const

/** The paper sources the panel offers, in display order. */
const SOURCES = ['arxiv', 'hf-daily', 'semantic-scholar'] as const

/** Locale key per export format (kept literal-typed for `t`). */
const EXPORT_LABEL_KEY = {
  markdown: 'recommend.exportMarkdown',
  csv: 'recommend.exportCsv',
  bibtex: 'recommend.exportBibtex',
} as const

/** The persisted slice of one search's config (owned by the session store). */
export type PersistedConfig = RecommendConfigDraft

/** Split a comma/line separated phrases textarea into trimmed non-empty phrases. */
export function splitPhrases(text: string): string[] {
  return text.split(/[,，\n]/).map((s) => s.trim()).filter((s) => s !== '')
}

/** Map one ranked candidate to a download pick (the metadata the host echoes back). */
export function toPick(cand: RecommenderCandidate): RecommendPick {
  return { id: cand.id, source: cand.source, title: cand.title, authors: cand.authors, published: cand.published, url: cand.url, pdfUrl: cand.pdfUrl }
}

export interface RecommendPanelProps {
  store: LibraryStore
  onClose: () => void
  /** Seed a paper's title and run the search immediately (“find similar”).
   *  `mode: 'precise'` (from a reference citation) runs a single focused round
   *  with richer per-candidate notes instead of the full multi-round search.
   *  `token` changes on every request, which is what lets a second “find
   *  similar” reach a panel that is already open. */
  seed?: { title: string; mode?: 'search' | 'precise'; token?: number }
}

/** The parked session a seed created, so precise mode stays bound to it. */
interface SeededSession {
  id: string
  mode: 'search' | 'precise'
}

/** Article recommender + picker panel (fetch/rank here; download on demand). */
export function RecommendPanel({ store, onClose, seed }: RecommendPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  // A seeded run opens as its OWN parked session so it never clobbers a search
  // the user already had waiting. The seeded session's id is recorded next to it
  // because precise mode is a property of THAT session — reading it from a
  // component-level ref leaked it into every other session in the panel.
  const [initial] = useState(() => {
    const base = loadStoredSessions()
    if (seed === undefined) return { sessions: base, seeded: null as SeededSession | null }
    const created = createSession(Date.now(), { query: seed.title })
    return {
      sessions: { ...upsertSession(base, created), activeId: created.id },
      seeded: { id: created.id, mode: seed.mode === 'precise' ? 'precise' as const : 'search' as const },
    }
  })
  const [sessions, setSessions] = useState<RecommendSessionsState>(initial.sessions)
  // The active session is the single source of truth for every editable field:
  // keeping a second draft copy in component state is what makes “switch
  // sessions” write the previous session's text into the next one.
  const session = activeSession(sessions) ?? sessions.sessions[0]!
  const activeId = session.id

  /** Which session a seed created (null for a plain, unseeded panel). */
  const [seeded, setSeeded] = useState<SeededSession | null>(initial.seeded)
  /**
   * Precise mode — one focused round against an exact citation title. True only
   * while the SEEDED session is the one on screen: switching to (or creating)
   * another session must fall back to a normal multi-round keyword search,
   * otherwise that session's query would be sent as a verbatim anchor title with
   * `maxRounds: 1` and no translation.
   */
  const precise = seeded !== null && seeded.mode === 'precise' && seeded.id === activeId
  const [advanced, setAdvanced] = useState(false)
  /** Whether the “use read papers as seeds” lookup is in flight. */
  const [seedBusy, setSeedBusy] = useState(false)
  const [models, setModels] = useState<readonly ModelOption[]>([])
  /**
   * True once the model list came back empty. “No models yet” and “the model
   * service is down” look identical in `models`, but they need different advice —
   * and either way a run button that silently does nothing is a bug.
   */
  const [modelsUnavailable, setModelsUnavailable] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameText, setRenameText] = useState('')
  /** Cards whose original abstract is expanded, keyed by `${source}-${id}`. */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const dialogSizing = useDialogSizing('dsh-reader:recommend-dialog-size')

  // Precise mode, step 1: the located exact paper (its own card, no LLM).
  const [target, setTarget] = useState<(RecommenderCandidate & { abstract?: string }) | null>(null)
  const [locating, setLocating] = useState(false)
  // Precise mode, step 2: template-dimension analysis of the target paper.
  const [analysis, setAnalysis] = useState<string | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const analyzeAbortRef = useRef<AbortController | null>(null)
  // Institutional (non-arXiv) half-auto download: prepare → wait user → collect.
  const [instBusy, setInstBusy] = useState(false)
  const [instStatus, setInstStatus] = useState<string | null>(null)
  const [instSaved, setInstSaved] = useState<string | null>(null)
  // When the paper page was opened — collect only accepts files downloaded
  // after this, so an unrelated older PDF in the browser's Downloads is never
  // mistaken for the one the user just saved.
  const [instSince, setInstSince] = useState<number | null>(null)

  /** Whether the query/config blocks are expanded; collapsed → the candidate
   *  list gets the dialog's whole height (space saver). */
  const { open: configOpen, toggle: toggleConfig } = useCollapsible('dsh.reader.recommendConfigOpen', true)
  /**
   * Which of the two entry points is showing.
   *
   * They answer different questions — “what should I read about X?” versus
   * “where is this exact paper?” — and stacking them vertically made the second
   * one read as a sub-box of the search session above it (`未命名搜索 · 0 篇`
   * followed immediately by `按线索查`). A tab makes the two peers, which is what
   * they are. The mode is view state, not search config: the parked sessions
   * belong to semantic search, so it must not be written into them.
   */
  const [mode, setMode] = useState<'search' | 'lookup'>('search')

  // Running state is per SESSION and comes from the runner, not from a single
  // component field: with one shared `runningId`, starting a second session's
  // search made the first one look stopped (no progress, no stop button) even
  // though its host job was still going — which reads as “only one can run”.
  const runnerState = useSyncExternalStore(recommendRunner.subscribe, recommendRunner.getSnapshot)
  const running = runnerState.running[activeId] !== undefined
  /** Candidate ids whose file is being fetched right now (per card, not global). */
  const downloadingIds = runnerState.downloading
  /** One-off status line of a non-search action (e.g. “seen list reset”). */
  const [notice, setNotice] = useState<{ id: string; message: string } | null>(null)
  const progressText = running
    ? runnerState.running[activeId] ?? ''
    : notice !== null && notice.id === activeId ? notice.message : ''

  // ─── session store plumbing ───────────────────────────────────────────────

  /** Patch one session by id, deriving the change from its latest record. */
  const patchById = useCallback((id: string, patch: Partial<RecommendSession> | ((current: RecommendSession) => Partial<RecommendSession>)): void => {
    setSessions((prev) => {
      const current = prev.sessions.find((item) => item.id === id)
      if (current === undefined) return prev
      const changes = typeof patch === 'function' ? patch(current) : patch
      return patchSession(prev, id, { ...changes, updatedAt: Date.now() })
    })
  }, [])

  /** Patch the session the user is looking at. */
  const patchActive = useCallback((patch: Partial<RecommendSession> | ((current: RecommendSession) => Partial<RecommendSession>)): void => {
    patchById(activeId, patch)
  }, [activeId, patchById])

  const storeRef = useRef(sessions)
  storeRef.current = sessions

  // Persist the parked sessions (debounced), and flush once on unmount so a
  // change made in the last 400ms is not lost when the panel closes.
  useEffect(() => {
    const timer = window.setTimeout(() => writeStoredSessions(sessions), SESSIONS_SAVE_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [sessions])
  useEffect(() => () => writeStoredSessions(storeRef.current), [])

  // ─── a second “find similar” while the panel is already open ───────────────
  //
  // The first seed is handled by the state initialiser above; a LATER one
  // (another reference or the per-PDF “find similar”) arrives as a new `token`
  // and must park its own session. Doing this with an effect — instead of
  // re-keying the panel — is what keeps the debounced store single-writer:
  // a remount would read localStorage during render, before the outgoing
  // instance's unmount flush, and then overwrite that flush with stale data
  // (silently losing the last few hundred ms of edits).
  const seedTokenRef = useRef(seed?.token)
  useEffect(() => {
    if (seed === undefined || seed.token === undefined || seed.token === seedTokenRef.current) return
    seedTokenRef.current = seed.token
    const created = createSession(Date.now(), { query: seed.title })
    setSessions((prev) => ({ ...upsertSession(prev, created), activeId: created.id }))
    setSeeded({ id: created.id, mode: seed.mode === 'precise' ? 'precise' : 'search' })
    // The precise-mode scratch state belongs to the seed being replaced.
    setTarget(null)
    setAnalysis(null)
    setLocating(false)
    setRenaming(false)
    setNotice(null)
  }, [seed])

  // A session can also disappear WITHOUT an explicit delete: `capSessions`
  // silently evicts the least recently touched one past MAX_SESSIONS. Its
  // background runs have to stop too, or they keep spending model quota with no
  // row left to stop them from (and the toolbar counts a search nobody can see).
  const knownSessionIdsRef = useRef<Set<string>>(new Set(initial.sessions.sessions.map((item) => item.id)))
  useEffect(() => {
    const current = new Set(sessions.sessions.map((item) => item.id))
    for (const id of knownSessionIdsRef.current) {
      if (!current.has(id)) recommendRunner.abandon(id)
    }
    knownSessionIdsRef.current = current
  }, [sessions])

  // ─── background runs: the search outlives this panel ──────────────────────
  //
  // The runner is a module-level singleton holding the SSE subscription, so
  // unmounting this panel does not interrupt a running search (a component
  // effect would be torn down with it — the exact bug this replaces). All this
  // panel does is hand the runner a sink that renders into React state, and
  // re-attach to anything the host is still running.
  useEffect(() => {
    const sink: RecommendRunnerSink = {
      patch: (id, changes) => patchById(id, changes),
    }
    recommendRunner.setSink(sink)
    // Re-attach: after a reload (or after the panel was closed mid-search) this
    // is the only way back to a run that is still spending model quota.
    void recommendRunner.resume(state.root, storeRef.current.sessions)
    return () => {
      // Drop only the sink. The subscription — and the host-side run — go on.
      recommendRunner.setSink(null)
    }
  }, [state.root, patchById])

  // ─── model + thinking intensity ───────────────────────────────────────────

  /** In flight state, so the “retry” control can show that it is working. */
  const [modelsLoading, setModelsLoading] = useState(true)
  /**
   * Load (or reload) the model list.
   *
   * Split out of the effect because an empty list is recoverable: the model
   * service can be briefly unavailable, and without a retry the only way back
   * was to close and re-open the panel.
   */
  const loadModels = useCallback(async (): Promise<void> => {
    setModelsLoading(true)
    try {
      const list = await new ReaderApi().listModels()
      setModels(list)
      setModelsUnavailable(list.length === 0)
    } catch {
      setModelsUnavailable(true)
    } finally {
      setModelsLoading(false)
    }
  }, [])

  useEffect(() => { void loadModels() }, [loadModels])

  // Keep the ACTIVE session's model valid: a stored key whose provider/model
  // disappeared upstream must not silently break the run button.
  useEffect(() => {
    if (models.length === 0) return
    setSessions((prev) => {
      const current = activeSession(prev)
      if (current === null) return prev
      const available = new Set(models.map(modelKeyOf))
      if (available.has(current.modelKey)) return prev
      return patchSession(prev, current.id, { modelKey: preferredModelKey(models), updatedAt: Date.now() })
    })
  }, [models, activeId])

  const currentModel = models.find((model) => modelKeyOf(model) === session.modelKey)
  const reasoning = currentModel?.reasoning
  const supportedEffort = session.effort !== '' && reasoning !== undefined
    && (reasoning.efforts.some((effort) => effort.id === session.effort) || reasoning.defaultEffort === session.effort)
    ? session.effort
    : undefined
  const effortSupported = supportsEffort(currentModel)
  const effortOptions = effortChoices(reasoning, t('ai.effort.default'))

  // A stored effort must belong to the current model's own menu — a pick made
  // on another model must never leak into a request.
  useEffect(() => {
    if (models.length === 0 || session.effort === '') return
    if (supportedEffort !== undefined) return
    patchById(activeId, { effort: '' })
  }, [models, activeId, session.effort, supportedEffort, patchById])

  /** The effort actually forwarded for one session (its pick, else the model default). */
  const effortFor = useCallback((target: RecommendSession): string | undefined => {
    const model = models.find((item) => modelKeyOf(item) === target.modelKey)
    const picked = target.effort !== '' && model?.reasoning !== undefined
      && (model.reasoning.efforts.some((effort) => effort.id === target.effort) || model.reasoning.defaultEffort === target.effort)
      ? target.effort
      : undefined
    return effortFromChoice(selectedEffortValue(model?.reasoning, picked))
  }, [models])

  /** Models grouped by provider so both `ustc` and `deepseek` rows are readable. */
  const modelGroups = useMemo(() => groupModelsByProvider(models), [models])
  /** The coupled provider→model selects derive from the session's persisted key. */
  const modelCoupling = useMemo(() => coupledModelSelect(models, session.modelKey), [models, session.modelKey])

  // ─── actions ──────────────────────────────────────────────────────────────

  /**
   * Run one search for `target` (the session snapshot taken at click time, so a
   * switch mid-run can never land the result in the wrong session).
   *
   * The run is handed to the host as a **background job** (via the runner): this
   * panel is a viewer from here on, so closing it — Esc, another reader view, a
   * reload — no longer aborts the search. Re-opening re-attaches and replays.
   *
   * `mode: 'neighbours'` is precise-mode step 3 — broad recall seeded by the
   * located title, rich per-candidate notes, both sources, up to 2 rounds.
   */
  const runSearch = useCallback((target: RecommendSession, mode: 'search' | 'neighbours', anchor?: { id: string; title: string }): void => {
    const q = target.query.trim()
    const split = splitModelKey(target.modelKey)
    if (q === '' || state.root === '' || split === null) {
      // These buttons are ENABLED, so returning silently reads as “the button is
      // broken” — which is exactly how it was reported. Say which precondition is
      // missing instead (the footer already renders `session.error`).
      patchById(target.id, {
        error: q === ''
          ? t('recommend.needQuery')
          : state.root === ''
            ? t('recommend.needWorkspace')
            : modelsUnavailable ? t('recommend.modelsUnavailable') : t('recommend.needModel'),
      })
      return
    }
    const { provider, model } = split
    const manualPhrases = splitPhrases(target.phrasesText)
    const exclude = splitPhrases(target.cfg.exclude)
    const neighbours = mode === 'neighbours'
    const config: RecommendConfig = neighbours
      ? {
          query: q,
          // “Find similar” keeps the citation-aware source on: its
          // recommendations are what make the neighbours actually similar.
          sources: ['arxiv', 'hf-daily', 'semantic-scholar'],
          categories: target.cfg.categories,
          timeWindowDays: target.cfg.timeWindowDays,
          showCount: target.cfg.showCount,
          autoTranslate: false,
          phrases: [q],
          mode: 'search',
          richReasons: true,
          maxRounds: 2,
          poolSize: target.cfg.poolSize,
          supplementTarget: Math.min(target.cfg.showCount, 12),
          ...(target.cfg.bias !== 'balanced' ? { bias: target.cfg.bias } : {}),
          ...(exclude.length > 0 ? { exclude } : {}),
          ...(target.seedTitles.length > 0 ? { seedTitles: target.seedTitles } : {}),
          // The paper itself as an anchor: Semantic Scholar reads it as “papers
          // citing / cited by this one”, not as one more keyword.
          ...(anchor !== undefined && anchor.id !== '' ? { similarTo: anchor } : {}),
        }
      : {
          query: q,
          sources: target.cfg.sources,
          categories: target.cfg.categories,
          timeWindowDays: target.cfg.timeWindowDays,
          showCount: target.cfg.showCount,
          autoTranslate: precise ? false : target.cfg.autoTranslate,
          // Precise seed: use the title verbatim as THE phrase, single round.
          phrases: precise ? [q] : (manualPhrases.length > 0 ? manualPhrases : undefined),
          mode: precise ? 'precise' : undefined,
          anchor: precise ? true : undefined,
          maxRounds: precise ? 1 : undefined,
          poolSize: target.cfg.poolSize,
          ...(target.cfg.bias !== 'balanced' ? { bias: target.cfg.bias } : {}),
          ...(exclude.length > 0 ? { exclude } : {}),
          ...(target.seedTitles.length > 0 ? { seedTitles: target.seedTitles } : {}),
        }
    const effort = effortFor(target)
    // A stale one-off notice (“seen list reset”) must not sit under a new run.
    setNotice(null)
    // Clearing the previous result is intentional: a stopped or failed attempt
    // must not keep looking like a finished one. It stays recoverable because
    // it lives in this session until the new run produces its own.
    //
    // Download outcomes (`statuses`) are deliberately NOT cleared: they are keyed
    // by candidate id, so they cannot leak onto a different paper, and wiping
    // them made every already-downloaded card flip back to a “download” button
    // after a re-run or a neighbours search (which even keeps the old result).
    patchById(target.id, {
      phase: 'running',
      error: null,
      ...(neighbours ? {} : { result: null, selected: [] }),
    })
    // Starting a run for the same session supersedes the previous one: the host
    // stops the older job, so two searches can never race into one session.
    void recommendRunner.start({
      cwd: state.root,
      sessionId: target.id,
      config,
      provider,
      model,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    })
  }, [state.root, effortFor, patchById, precise, modelsUnavailable])

  /** Stop the running search (it stays parked, re-runnable with 重新生成). */
  const stopRun = useCallback((): void => {
    if (!recommendRunner.isRunning(activeId)) return
    // This stops the host-side run too — a background search must not keep
    // spending model quota after the user asked it to stop.
    recommendRunner.stop(activeId)
  }, [activeId])

  /** Re-run the active session's own search exactly as configured. */
  const regenerate = useCallback((): void => {
    void runSearch(session, 'search')
  }, [runSearch, session])

  /**
   * Hand a download batch to the runner (a host-side background job).
   *
   * Nothing is awaited and nothing is locked: starting a second paper's download
   * while the first is still coming down is the normal case, and each card is
   * tracked by candidate id, so one slow file never greys out the others.
   */
  const download = useCallback((picks: RecommendPick[]): void => {
    if (state.root === '' || picks.length === 0) return
    // The session's “after download” switches travel with the batch: the host
    // applies them per paper as it lands, so they also hold when the panel is
    // already closed.
    const after: DownloadAfter = {
      ...(session.cfg.afterBacklog ? { backlog: true } : {}),
      ...(session.cfg.afterPromote ? { promote: true } : {}),
    }
    void recommendRunner.startDownload({
      cwd: state.root,
      sessionId: session.id,
      picks,
      ...(Object.keys(after).length > 0 ? { after } : {}),
    })
  }, [state.root, session])

  const downloadSelected = useCallback((): void => {
    const result = session.result
    if (result === null) return
    download(result.candidates.filter((cand) => session.selected.includes(cand.id)).map(toPick))
  }, [session, download])

  /**
   * Hand the visible batch out in the chosen format.
   *
   * Markdown / BibTeX go to the clipboard (they are pasted into a report or a
   * `.bib`); CSV is saved as a file with a BOM, because that is what makes Excel
   * read the Chinese columns as UTF-8 instead of mojibake.
   */
  const exportBatch = useCallback(async (format: CandidateExportFormat): Promise<void> => {
    const candidates = session.result?.candidates.filter((cand) => !session.dismissed.includes(cand.id)) ?? []
    if (candidates.length === 0) return
    const text = exportCandidates(candidates, format)
    const label = t(EXPORT_LABEL_KEY[format])
    if (format === 'csv') {
      try {
        const blob = new Blob([`\uFEFF${text}`], { type: 'text/csv;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = exportFileName(format)
        anchor.click()
        URL.revokeObjectURL(url)
        setNotice({ id: session.id, message: fill(t('recommend.exportSaved'), { format: label }) })
      } catch {
        patchActive({ error: t('recommend.exportFailed') })
      }
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      setNotice({ id: session.id, message: fill(t('recommend.exportCopied'), { format: label }) })
    } catch {
      // Clipboard access is not always granted (insecure origin, denied
      // permission): say so instead of pretending the copy happened.
      patchActive({ error: t('recommend.exportFailed') })
    }
  }, [session, patchActive])

  /**
   * Seed the next search with the papers this workspace has read.
   *
   * The titles are derived from file names on the host, so they are hints, not
   * exact titles — the count plus the tooltip are what keep that honest.
   */
  const loadSeeds = useCallback(async (): Promise<void> => {
    if (state.root === '') return
    setSeedBusy(true)
    try {
      const result = await new ReaderApi().listRecommendSeeds(state.root)
      if (!result.ok) {
        patchActive({ error: result.error.message })
        return
      }
      if (result.value.seeds.length === 0) {
        patchActive({ error: t('recommend.seedsEmpty') })
        return
      }
      patchActive({ seedTitles: result.value.seeds.map((seed) => seed.title) })
    } catch (caught) {
      patchActive({ error: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setSeedBusy(false)
    }
  }, [state.root, patchActive])

  const resetRecall = useCallback(async (): Promise<void> => {
    if (state.root === '') return
    const result = await new ReaderApi().resetRecall(state.root)
    if (result.ok) setNotice({ id: session.id, message: t('recommend.recallCleared') })
  }, [state.root, session.id])

  // ─── session bar handlers ────────────────────────────────────────────────

  const newSession = useCallback((): void => {
    // Carry the model + thinking intensity over: a brand-new session that
    // silently dropped them left the search button disabled until the model
    // list effect caught up.
    const created = createSession(Date.now(), { cfg: session.cfg, modelKey: session.modelKey, effort: session.effort })
    setSessions((prev) => ({ ...upsertSession(prev, created), activeId: created.id }))
    setRenaming(false)
  }, [session.cfg, session.modelKey, session.effort])

  /** Delete the active session, stopping its background runs first. */
  const deleteSession = useCallback((): void => {
    // A deleted session must not leave a host job spending model quota with no
    // row left to stop it (nor a ghost entry in the toolbar's running badge).
    recommendRunner.abandon(activeId)
    setSessions((prev) => removeSession(prev, activeId, Date.now()))
    setRenaming(false)
  }, [activeId])

  const commitRename = useCallback((): void => {
    setSessions((prev) => renameSession(prev, activeId, renameText))
    setRenaming(false)
  }, [activeId, renameText])

  // Precise mode, step 1: locate the exact paper cheaply (no LLM) as soon as
  // the workspace is ready. This is the "get the definite paper first" step —
  // finding neighbours is a separate explicit action below.
  useEffect(() => {
    // Bound to the seeded session: `precise` is only true while that session is
    // the active one, so switching away both hides the target card and stops
    // this lookup from re-running for an unrelated query.
    if (!precise) return
    if (state.root === '' || session.query.trim() === '') return
    let cancelled = false
    setLocating(true)
    void new ReaderApi().locatePaper(state.root, session.query.trim()).then((result) => {
      if (cancelled) return
      setLocating(false)
      if (result.ok) setTarget(result.value.paper as (RecommenderCandidate & { abstract?: string }) | null)
      else setTarget(null)
    }).catch(() => { if (!cancelled) setLocating(false) })
    return () => { cancelled = true }
  }, [precise, state.root]) /* eslint-disable-line react-hooks/exhaustive-deps -- query is the seed title */

  const analyzeTarget = useCallback(async (): Promise<void> => {
    if (target === null || (target as { abstract?: string }).abstract === undefined || session.modelKey === '') return
    const split = splitModelKey(session.modelKey)
    if (split === null) return
    analyzeAbortRef.current?.abort()
    const controller = new AbortController()
    analyzeAbortRef.current = controller
    const effort = effortFor(session)
    setAnalyzing(true)
    setAnalysis(null)
    patchActive({ error: null })
    try {
      const result = await new ReaderApi().analyzePaper(
        { title: target.title, abstract: (target as { abstract?: string }).abstract as string, published: target.published },
        { provider: split.provider, model: split.model, signal: controller.signal, ...(effort !== undefined ? { reasoningEffort: effort } : {}) },
      )
      if (result.ok) setAnalysis(result.value.text)
      else if (!controller.signal.aborted) patchActive({ error: result.error.message })
    } catch (caught) {
      if (!controller.signal.aborted) patchActive({ error: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      if (analyzeAbortRef.current === controller) analyzeAbortRef.current = null
      setAnalyzing(false)
    }
  }, [target, session, effortFor, patchActive])

  const stopAnalyze = useCallback((): void => {
    analyzeAbortRef.current?.abort()
  }, [])

  /** Institutional step 1: open the paper in the user's browser + stage. */
  const instPrepare = useCallback(async (): Promise<void> => {
    if (state.root === '' || session.query.trim() === '' || instBusy) return
    setInstBusy(true)
    setInstSaved(null)
    patchActive({ error: null })
    try {
      const result = await new ReaderApi().instPrepare(
        state.root,
        { title: session.query.trim(), ...(target !== null && target !== undefined && target.url !== '' ? { url: target.url } : {}) },
      )
      if (result.ok) {
        setInstSince(result.value.openedAt)
        setInstStatus(result.value.instruction)
        window.setTimeout(() => setInstStatus(null), 20000)
      } else {
        patchActive({ error: result.error.message })
      }
    } catch (caught) {
      patchActive({ error: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setInstBusy(false)
    }
  }, [state.root, session.query, target, instBusy, patchActive])

  /** Institutional step 2: collect the PDF the user just downloaded. */
  const instCollect = useCallback(async (): Promise<void> => {
    if (state.root === '' || session.query.trim() === '' || instBusy) return
    setInstBusy(true)
    patchActive({ error: null })
    try {
      const result = await new ReaderApi().instCollect(state.root, {
        title: session.query.trim(),
        source: 'inst',
        ...(instSince !== null ? { since: instSince } : {}),
      })
      if (result.ok) {
        setInstSaved(result.value.downloadedPath)
        setInstStatus(null)
      } else {
        patchActive({ error: result.error.message })
      }
    } catch (caught) {
      patchActive({ error: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      setInstBusy(false)
    }
  }, [state.root, session.query, instBusy, instSince, patchActive])

  // A seeded 'search' panel (“find similar” from the whole article) fires the
  // search once the preferred model has loaded, without further interaction.
  //
  // The flag is a ONE-SHOT that must be consumed as soon as it can be judged —
  // including when the judgement is “don't run”. The old version only cleared it
  // on the run path, so a seed opened while another search was in the background
  // stayed armed and fired later, the moment that background count returned to
  // zero — wiping the results the user was reading and spending quota again.
  const [autoRunArmed, setAutoRunArmed] = useState(seed !== undefined && seed.mode !== 'precise')
  useEffect(() => {
    if (seeded === null || seeded.mode !== 'search') return
    setAutoRunArmed(true)
  }, [seeded])
  useEffect(() => {
    if (!autoRunArmed) return
    if (seeded === null || session.id !== seeded.id) return
    // Wait for the model list; until a model is chosen there is nothing to run.
    if (session.modelKey === '') return
    setAutoRunArmed(false)
    // Several sessions may run side by side by design, but the seed must not
    // start a SECOND search on top of one that is already spending quota.
    if (runnerState.count > 0) return
    void runSearch(session, 'search')
  }, [autoRunArmed, seeded, session, runnerState.count, runSearch])

  /** Open a downloaded paper in the reader (from its tmp/ rel path). */
  const openDownloaded = (path: string): void => {
    store.openPdf(path)
  }

  const result = session.result
  const searching = running
  /**
   * What the list actually shows: a candidate marked “不对口” is hidden (but
   * remembered in the session, so a re-run does not put it back on top).
   */
  const visible = result === null ? [] : result.candidates.filter((cand) => !session.dismissed.includes(cand.id))

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.recommendDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('recommend.title')}</span>
          <span className={css.aiHeaderActions}>
            <button
              type="button"
              className={css.aiClose}
              onClick={dialogSizing.toggleFullscreen}
              title={dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint')}
            >
              {dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen')}
            </button>
            <button type="button" className={css.aiClose} onClick={onClose}>{t('ai.close')}</button>
          </span>
        </div>

        <div className={css.recommendModeBar}>
          <button
            type="button"
            className={`${css.recommendModeTab} ${mode === 'search' ? css.recommendModeTabActive : ''}`}
            onClick={() => setMode('search')}
          >
            {t('recommend.modeSearch')}
          </button>
          <button
            type="button"
            className={`${css.recommendModeTab} ${mode === 'lookup' ? css.recommendModeTabActive : ''}`}
            onClick={() => setMode('lookup')}
          >
            {t('recommend.modeLookup')}
          </button>
          <span className={css.recommendModeHint}>
            {mode === 'search' ? t('recommend.modeSearchHint') : t('recommend.modeLookupHint')}
          </span>
        </div>

        {mode === 'lookup' ? (
          <LookupBox
            root={state.root}
            onDownload={(cand) => download([toPick(cand)])}
            onFindSimilar={(cand) => { store.requestSimilar(cand.title) }}
            onOpenLocal={openDownloaded}
            isDownloading={(candidateId) => downloadingIds[downloadKey(activeId, candidateId)] === true}
            onStopDownload={(candidateId) => recommendRunner.stopDownload(activeId, candidateId)}
            statusOf={(candidateId) => session.statuses[candidateId]}
          />
        ) : (
        <>
        <div className={css.aiSessionBar}>
          <span className={css.aiScopeLabel}>{t('recommend.session')}</span>
          <select
            className={css.aiSelect}
            value={activeId}
            title={t('recommend.sessionHint')}
            onChange={(event) => { setSessions((prev) => setActiveSession(prev, event.target.value)); setRenaming(false) }}
          >
            {sessions.sessions.map((item) => (
              <option key={item.id} value={item.id}>
                {fill(t('recommend.sessionRow'), {
                  // Flag the sessions that are running in the background right
                  // now: several can run at once, and the dropdown is the only
                  // place that shows all of them at a glance.
                  title: `${sessionTitle(item) || t('recommend.sessionUntitled')}${runnerState.running[item.id] !== undefined ? ` · ${t('recommend.sessionRunning')}` : ''}`,
                  n: item.result?.candidates.length ?? 0,
                })}
              </option>
            ))}
          </select>
          {renaming ? (
            <>
              <input
                className={css.aiSessionRename}
                value={renameText}
                autoFocus
                spellCheck={false}
                onChange={(event) => setRenameText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') commitRename()
                  else if (event.key === 'Escape') setRenaming(false)
                }}
              />
              <button type="button" className={css.aiCopyBtn} onClick={commitRename}>{t('recommend.sessionRenameSave')}</button>
            </>
          ) : (
            <button
              type="button"
              className={css.aiCopyBtn}
              onClick={() => { setRenameText(sessionTitle(session)); setRenaming(true) }}
            >
              {t('recommend.sessionRename')}
            </button>
          )}
          <button
            type="button"
            className={css.aiCopyBtn}
            title={t('recommend.sessionDeleteHint')}
            onClick={deleteSession}
          >
            {t('recommend.sessionDelete')}
          </button>
          <button type="button" className={css.aiCopyBtn} onClick={newSession}>{t('recommend.sessionNew')}</button>
          <span className={css.aiSessionCount}>{fill(t('recommend.sessionCount'), { n: sessions.sessions.length })}</span>
        </div>

        {precise && (
          <div className={css.recommendTargetCard}>
            <div className={css.recommendTargetCardTitle}>{t('recommend.targetStep')}</div>
            {locating ? (
              <div className={css.recommendProgress}>{t('recommend.locating')}</div>
            ) : target !== null ? (
              <>
                <div className={css.recommendTargetPaper}>
                  <span className={css.recommendTargetBadge}>{t('recommend.targetBadge')}</span>
                  <span className={css.recommendItemTitle}>{target.title}</span>
                  <span className={css.recommendItemScore}>{target.source === 'arxiv' ? 'arXiv' : 'HF'}</span>
                </div>
                <div className={css.recommendItemMeta}>
                  {target.published}{target.authors !== '' ? ` · ${target.authors.slice(0, 120)}` : ''}
                </div>
                {(() => {
                  const targetAbstract = (target as { abstract?: string }).abstract
                  if (targetAbstract === undefined || targetAbstract.trim() === '') return null
                  const open = expanded[`target-${target.id}`] === true
                  return (
                    <>
                      {open && <div className={css.recommendAbstract}>{targetAbstract}</div>}
                      <div className={css.aiBar}>
                        <button
                          type="button"
                          className={css.pageBtn}
                          onClick={() => setExpanded((prev) => ({ ...prev, [`target-${target.id}`]: !open }))}
                        >
                          {open ? t('recommend.abstractHide') : t('recommend.abstractShow')}
                        </button>
                      </div>
                    </>
                  )
                })()}
                <div className={css.aiBar}>
                  <a className={css.recommendOpen} href={target.url} target="_blank" rel="noreferrer">{t('recommend.openOnline')}</a>
                  {(() => {
                    const st = session.statuses[target.id]
                    if (st !== undefined && st.downloadedPath !== null) {
                      return (
                        <button type="button" className={css.aiRunBtn} onClick={() => openDownloaded(st.downloadedPath as string)}>
                          {t('recommend.saved')}: {st.downloadedPath}
                        </button>
                      )
                    }
                    return (
                      <button
                        type="button"
                        className={css.aiRunBtn}
                        disabled={state.root === '' || runnerState.downloading[downloadKey(activeId, target.id)] === true}
                        onClick={() => download([toPick(target)])}
                      >
                        {t('refs.download')}
                      </button>
                    )
                  })()}
                </div>

                <div className={css.recommendStepTitle}>{t('recommend.analyzeStep')}</div>
                {analysis === null ? (
                  <div className={css.aiBar}>
                    <button
                      type="button"
                      className={css.pageBtn}
                      disabled={analyzing || session.modelKey === '' || (target as { abstract?: string }).abstract === undefined}
                      onClick={() => void analyzeTarget()}
                    >
                      {analyzing ? t('recommend.analyzing') : t('recommend.analyze')}
                    </button>
                    {analyzing && (
                      <button type="button" className={css.pageBtn} onClick={stopAnalyze}>{t('recommend.stop')}</button>
                    )}
                  </div>
                ) : (
                  <>
                    <div className={css.aiBar}>
                      <button type="button" className={css.pageBtn} onClick={() => void analyzeTarget()}>{t('recommend.redo')}</button>
                    </div>
                    <div className={css.recommendAnalysis}>
                      <MarkdownRenderer markdown={analysis} />
                    </div>
                  </>
                )}

                <div className={css.recommendStepTitle}>{t('recommend.neighboursStep')}</div>
                <div className={css.aiBar}>
                  <button
                    type="button"
                    className={css.aiRunBtn}
                    disabled={searching || state.root === '' || session.modelKey === ''}
                    onClick={() => void runSearch(session, 'neighbours', target !== null ? { id: target.id, title: target.title } : undefined)}
                  >
                    {searching ? t('recommend.working') : (result !== null ? t('recommend.redo') : t('recommend.findNeighbours'))}
                  </button>
                  {searching && (
                    <button type="button" className={css.aiRunBtn} onClick={stopRun}>{t('recommend.stop')}</button>
                  )}
                  {!searching && session.phase !== 'idle' && (
                    <button
                      type="button"
                      className={css.pageBtn}
                      disabled={session.modelKey === '' || session.query.trim() === ''}
                      title={session.modelKey === '' ? t('recommend.needModel') : t('recommend.regenerateHint')}
                      onClick={() => void runSearch(session, 'neighbours', target !== null ? { id: target.id, title: target.title } : undefined)}
                    >
                      {t('recommend.regenerate')}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className={css.recommendEmpty}>{t('recommend.targetNotFound')}</div>
            )}

            {!locating && (
              <>
                <div className={css.aiBar}>
                  <button type="button" className={css.pageBtn} disabled={instBusy} onClick={() => void instPrepare()}>
                    {t('recommend.instDownload')}
                  </button>
                  {(instStatus !== null || instSaved !== null) && (
                    <button type="button" className={css.pageBtn} disabled={instBusy} onClick={() => void instCollect()}>
                      {t('recommend.instCollect')}
                    </button>
                  )}
                </div>
                {instStatus !== null && <div className={css.recommendInstHint}>{instStatus}</div>}
                {instSaved !== null && (
                  <button type="button" className={css.pageBtn} onClick={() => openDownloaded(instSaved)}>
                    {t('recommend.saved')}: {instSaved}
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {configOpen ? (
          <>
            <div className={css.aiBar}>
              <button type="button" className={css.pageBtn} onClick={toggleConfig}>
                {t('recommend.hideConfigInputs')}
              </button>
            </div>
            <textarea
              className={css.recommendQuery}
              data-recommend-query=""
              value={session.query}
              onChange={(event) => patchActive({ query: event.target.value })}
              placeholder={t('recommend.placeholder')}
              spellCheck={false}
            />

            <div className={css.aiBar}>
              <span className={css.aiScopeLabel}>{t('recommend.phrases')}</span>
              <input
                className={css.recommendPhrases}
                value={session.phrasesText}
                onChange={(event) => patchActive({ phrasesText: event.target.value })}
                placeholder={t('recommend.phrasesHint')}
                spellCheck={false}
              />
            </div>

            <div className={css.aiBar} title={t('recommend.seedsHint')}>
              <span className={css.aiScopeLabel}>{t('recommend.seeds')}</span>
              {session.seedTitles.length > 0 ? (
                <>
                  <span className={css.recommendProgress} title={session.seedTitles.join('；')}>
                    {fill(t('recommend.seedsOn'), { n: session.seedTitles.length })}
                  </span>
                  <button type="button" className={css.pageBtn} onClick={() => patchActive({ seedTitles: [] })}>
                    {t('recommend.seedsClear')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={css.pageBtn}
                  disabled={seedBusy || state.root === ''}
                  onClick={() => void loadSeeds()}
                >
                  {seedBusy ? t('recommend.seedsLoading') : t('recommend.seedsUse')}
                </button>
              )}
            </div>

            <div className={css.aiBar}>
              <span className={css.aiScopeLabel}>{t('recommend.model')}</span>
              {/* 两级联动：先 provider，模型列表取决于它。都写回会话的 modelKey。 */}
              <select
                className={css.aiSelect}
                value={modelCoupling.provider}
                disabled={models.length === 0}
                onChange={(event) => patchActive({ modelKey: coupledModelSelect(models, `${event.target.value}${MODEL_KEY_SEP}`).effectiveKey, effort: '' })}
                title={t('recommend.modelHint')}
              >
                {modelGroups.map(([provider, groupModels]) => (
                  <option key={provider} value={provider}>{providerLabel(provider, groupModels)}</option>
                ))}
              </select>
              <select
                className={css.aiSelect}
                value={session.modelKey}
                disabled={models.length === 0}
                onChange={(event) => patchActive({ modelKey: event.target.value, effort: '' })}
                title={t('recommend.modelHint')}
              >
                {modelCoupling.models.map((model) => (
                  <option key={modelKeyOf(model)} value={modelKeyOf(model)}>{modelLabel(model)}</option>
                ))}
              </select>
              {modelsUnavailable && (
                <button
                  type="button"
                  className={css.pageBtn}
                  disabled={modelsLoading}
                  title={t('recommend.modelsUnavailable')}
                  onClick={() => void loadModels()}
                >
                  {modelsLoading ? t('recommend.modelsLoading') : t('recommend.modelsRetry')}
                </button>
              )}
              {effortSupported && (
                <>
                  <span className={css.aiScopeLabel}>{t('ai.effort')}</span>
                  <select
                    className={css.aiSelect}
                    title={t('ai.effort.hint')}
                    value={selectedEffortValue(reasoning, supportedEffort)}
                    onChange={(event) => patchActive({ effort: effortFromChoice(event.target.value) ?? '' })}
                  >
                    {effortOptions.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </>
              )}
            </div>

            <div className={css.aiBar}>
              <span className={css.aiScopeLabel}>{t('recommend.sources')}</span>
              {SOURCES.map((id) => (
                <label key={id} className={css.recommendCheck}>
                  <input
                    type="checkbox"
                    checked={session.cfg.sources.includes(id)}
                    onChange={() => patchActive((current) => ({
                      cfg: {
                        ...current.cfg,
                        sources: current.cfg.sources.includes(id)
                          ? current.cfg.sources.filter((s) => s !== id)
                          : [...current.cfg.sources, id],
                      },
                    }))}
                  />
                  <span title={id === 'semantic-scholar' ? t('recommend.sourceS2Hint') : undefined}>
                    {id === 'arxiv' ? 'arXiv' : id === 'hf-daily' ? t('recommend.sourceHf') : t('recommend.sourceS2')}
                  </span>
                </label>
              ))}
            </div>

            <div className={css.aiBar}>
              <button type="button" className={css.pageBtn} onClick={() => setAdvanced((v) => !v)}>
                {advanced ? t('recommend.hideConfig') : t('recommend.showConfig')}
              </button>
              {searching && <span className={css.recommendProgress}>{progressText || t('recommend.working')}</span>}
            </div>

            {advanced && (
              <div className={css.recommendAdvanced}>
                <div className={css.aiBar}>
                  <span className={css.aiScopeLabel}>{t('recommend.categories')}</span>
                  {ARXIV_CATEGORIES.map((cat) => (
                    <label key={cat} className={css.recommendCheck}>
                      <input
                        type="checkbox"
                        checked={session.cfg.categories.includes(cat)}
                        onChange={() => patchActive((current) => ({
                          cfg: {
                            ...current.cfg,
                            categories: current.cfg.categories.includes(cat)
                              ? current.cfg.categories.filter((c) => c !== cat)
                              : [...current.cfg.categories, cat],
                          },
                        }))}
                      />
                      <span>{cat}</span>
                    </label>
                  ))}
                </div>
                <div className={css.aiBar}>
                  <span className={css.aiScopeLabel} title={t('recommend.timeWindowHint')}>{t('recommend.timeWindow')}</span>
                  <select
                    className={css.aiSelect}
                    title={t('recommend.timeWindowHint')}
                    value={session.cfg.timeWindowDays}
                    onChange={(event) => patchActive((current) => ({ cfg: { ...current.cfg, timeWindowDays: Number(event.target.value) } }))}
                  >
                    {TIME_WINDOW_DAYS.map((days) => (
                      <option key={days} value={days}>{t(TIME_WINDOW_LABELS[days]!)}</option>
                    ))}
                  </select>
                  <span className={css.aiScopeLabel} title={t('recommend.poolHint')}>{t('recommend.pool')}</span>
                  <select
                    className={css.aiSelect}
                    title={t('recommend.poolHint')}
                    value={session.cfg.poolSize}
                    onChange={(event) => patchActive((current) => ({ cfg: { ...current.cfg, poolSize: Number(event.target.value) } }))}
                  >
                    {POOL_SIZES.map((size) => (
                      <option key={size} value={size}>{fill(t('recommend.poolOption'), { n: size })}</option>
                    ))}
                  </select>
                  <span className={css.aiScopeLabel}>{t('recommend.showCount')}</span>
                  <select
                    className={css.aiSelect}
                    value={session.cfg.showCount}
                    onChange={(event) => patchActive((current) => ({ cfg: { ...current.cfg, showCount: Number(event.target.value) } }))}
                  >
                    {SHOW_COUNTS.map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                  <label className={css.recommendCheck}>
                    <input
                      type="checkbox"
                      checked={session.cfg.autoTranslate}
                      onChange={(event) => patchActive((current) => ({ cfg: { ...current.cfg, autoTranslate: event.target.checked } }))}
                    />
                    <span>{t('recommend.autoTranslate')}</span>
                  </label>
                  <button type="button" className={css.pageBtn} onClick={() => void resetRecall()}>{t('recommend.resetRecall')}</button>
                </div>
                <div className={css.aiBar} title={t('recommend.biasHint')}>
                  <span className={css.aiScopeLabel}>{t('recommend.bias')}</span>
                  {(['recent', 'balanced', 'classic'] as const).map((b) => (
                    <label key={b} className={css.recommendCheck}>
                      <input
                        type="radio"
                        name="recommend-bias"
                        checked={session.cfg.bias === b}
                        onChange={() => patchActive((current) => ({ cfg: { ...current.cfg, bias: b } }))}
                      />
                      <span>{t(`recommend.bias.${b}`)}</span>
                    </label>
                  ))}
                </div>
                <div className={css.aiBar}>
                  <span className={css.aiScopeLabel}>{t('recommend.exclude')}</span>
                  <input
                    className={css.recommendPhrases}
                    value={session.cfg.exclude}
                    onChange={(event) => patchActive((current) => ({ cfg: { ...current.cfg, exclude: event.target.value } }))}
                    placeholder={t('recommend.excludeHint')}
                    spellCheck={false}
                  />
                </div>
                <div className={css.aiBar} title={t('recommend.afterHint')}>
                  <span className={css.aiScopeLabel}>{t('recommend.after')}</span>
                  <label className={css.recommendCheck}>
                    <input
                      type="checkbox"
                      checked={session.cfg.afterBacklog}
                      onChange={(event) => patchActive((current) => ({ cfg: { ...current.cfg, afterBacklog: event.target.checked } }))}
                    />
                    <span>{t('recommend.afterBacklog')}</span>
                  </label>
                  <label className={css.recommendCheck}>
                    <input
                      type="checkbox"
                      checked={session.cfg.afterPromote}
                      onChange={(event) => patchActive((current) => ({ cfg: { ...current.cfg, afterPromote: event.target.checked } }))}
                    />
                    <span>{t('recommend.afterPromote')}</span>
                  </label>
                </div>
                <div className={css.aiMdHint}>{t('recommend.quotaHint')}</div>
              </div>
            )}
          </>
        ) : (
          <>
            <div className={css.aiComposerBar}>
              <button type="button" className={css.aiComposerBtn} onClick={toggleConfig}>
                {t('recommend.expandConfig')}
              </button>
              {result !== null && (
                <span className={css.recommendProgress}>{result.phrases.map((phrase) => `"${phrase}"`).join(' · ')}</span>
              )}
            </div>
          </>
        )}

        <div className={css.aiActions}>
          <button
            type="button"
            className={css.aiRunBtn}
            disabled={searching || session.query.trim() === '' || state.root === '' || session.modelKey === ''}
            onClick={() => void runSearch(session, 'search')}
          >
            {searching ? t('recommend.working') : result !== null ? t('recommend.anotherBatch') : t('recommend.search')}
          </button>
          {searching && (
            <button type="button" className={css.aiRunBtn} onClick={stopRun}>{t('recommend.stop')}</button>
          )}
          {!searching && session.phase !== 'idle' && (
            <button
              type="button"
              className={css.pageBtn}
              disabled={session.modelKey === '' || session.query.trim() === ''}
              title={session.modelKey === '' ? t('recommend.needModel') : t('recommend.regenerateHint')}
              onClick={regenerate}
            >
              {t('recommend.regenerate')}
            </button>
          )}
          {searching && progressText !== '' && <span className={css.recommendProgress}>{progressText}</span>}
          {!searching && session.phase === 'stopped' && (
            <span className={css.recommendProgress}>{t('recommend.stopped')}</span>
          )}
          {!searching && session.phase !== 'stopped' && progressText !== '' && (
            <span className={css.recommendProgress}>{progressText}</span>
          )}
        </div>

        {session.error !== null && <div className={css.aiError}>{session.error}</div>}

        {result !== null && (
          <>
            {visible.length === 0 && (
              <div className={css.recommendEmpty}>
                {result.candidates.length > 0
                  ? fill(t('recommend.allDismissed'), { n: result.candidates.length })
                  : result.unscored !== undefined && result.unscored > 0 ? t('recommend.unscoredOnly') : t('recommend.empty')}
              </div>
            )}
            {/* The restore control normally lives in the batch footer, which is
                hidden when nothing is visible — so an all-dismissed batch needs
                its own way back. */}
            {visible.length === 0 && session.dismissed.length > 0 && (
              <div className={css.aiActions}>
                <button
                  type="button"
                  className={css.pageBtn}
                  onClick={() => setSessions((prev) => restoreDismissed(prev, activeId))}
                >
                  {fill(t('recommend.restoreDismissed'), { n: session.dismissed.length })}
                </button>
              </div>
            )}
            {result.phrases.length > 0 && (
              <div className={css.recommendSearched}>
                {t('recommend.searched')}: {result.phrases.map((phrase) => `"${phrase}"`).join(' · ')}
              </div>
            )}
            {/* Shown even for an empty list whenever there is something to
                explain (dropped-by-gate, a failed source, unscored papers) —
                otherwise "no candidates" hides the reason it is empty. */}
            <div className={css.recommendStats}>
              {result.pooled !== undefined && (
                <span>{' · '}{fill(t('recommend.funnel'), {
                  pooled: result.pooled,
                  ...(result.titlePicked !== undefined ? { picked: result.titlePicked } : { picked: '-' }),
                  shown: visible.length,
                })}</span>
              )}
              {fill(t('recommend.stats'), {
                scanned: result.scanned,
                dropped: result.dropped,
                shown: visible.length,
              })}
              {result.rounds > 1 && (
                <span>{' · '}{fill(t('recommend.rounds'), { n: result.rounds })}</span>
              )}
              {result.failed.length > 0 && (
                <span className={css.recommendWarn}>
                  {' · '}{fill(t('recommend.sourceFailed'), { sources: result.failed.join(' / ') })}
                </span>
              )}
              {result.unscored !== undefined && result.unscored > 0 && (
                <span className={css.recommendWarn}>
                  {' · '}{fill(t('recommend.unscored'), { n: result.unscored })}
                </span>
              )}
            </div>
            {visible.length > 0 && (
              <>
                <div className={css.recommendResults}>
                {visible.map((cand) => {
                  const status = session.statuses[cand.id]
                  const checked = session.selected.includes(cand.id)
                  const key = `${cand.source}-${cand.id}`
                  // Checking a candidate is the “I'm interested” gesture, so it
                  // opens the full card (overview + original abstract) by
                  // itself; the toggle below still overrides it either way.
                  const abstractOpen = expanded[key] ?? checked
                  const hasAbstract = cand.abstract !== undefined && cand.abstract.trim() !== ''
                  return (
                    <div key={key} className={`${css.recommendItem} ${checked ? css.recommendItemSelected : ''} ${cand.isTarget === true ? css.recommendItemTarget : ''}`}>
                      <div className={css.recommendItemHead}>
                        <label className={css.recommendCheck}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => patchActive((current) => ({
                              selected: current.selected.includes(cand.id)
                                ? current.selected.filter((id) => id !== cand.id)
                                : [...current.selected, cand.id],
                            }))}
                          />
                        </label>
                        <span className={css.searchLibBadge}>{cand.source === 'arxiv' ? 'arXiv' : 'HF'}</span>
                        {cand.isTarget === true && <span className={css.recommendTargetBadge}>{t('recommend.targetBadge')}</span>}
                        {cand.inLibrary !== undefined && cand.inLibrary !== '' && (
                          <span className={css.recommendInLibraryBadge} title={cand.inLibrary}>{t('recommend.inLibrary')}</span>
                        )}
                        <span className={css.recommendItemTitle}>{cand.title}</span>
                        {cand.verdict !== undefined && (
                          <span className={`${css.recommendVerdict} ${VERDICT_CLASS[cand.verdict]}`}>
                            {t(`recommend.verdict.${cand.verdict}`)}
                          </span>
                        )}
                        <span className={css.recommendItemScore}>{cand.score}</span>
                      </div>
                      <div className={css.recommendItemMeta}>
                        {cand.published}{cand.authors !== '' ? ` · ${cand.authors.slice(0, 80)}` : ''}
                        {cand.venue !== undefined && cand.venue !== '' ? ` · ${cand.venue}` : ''}
                        {cand.citationCount !== undefined ? ` · ${fill(t('recommend.citations'), { n: cand.citationCount })}` : ''}
                      </div>
                      {cand.summary !== undefined && cand.summary !== '' && (
                        <div className={css.recommendSummary}>
                          <span className={css.recommendFieldLabel}>{t('recommend.fieldSummary')}</span>
                          {cand.summary}
                        </div>
                      )}
                      {cand.reason !== '' && (
                        <div className={css.recommendItemReason}>
                          <span className={css.recommendFieldLabel}>{t('recommend.fieldFit')}</span>
                          {cand.reason}
                        </div>
                      )}
                      {abstractOpen && hasAbstract && (
                        <div className={css.recommendAbstract}>{cand.abstract}</div>
                      )}
                      <div className={css.aiBar}>
                        {downloadingIds[downloadKey(activeId, cand.id)] === true ? (
                          <>
                            <span className={css.recommendProgress}>{t('recommend.downloading')}</span>
                            <button
                              type="button"
                              className={css.pageBtn}
                              title={t('recommend.downloadStopHint')}
                              onClick={() => recommendRunner.stopDownload(activeId, cand.id)}
                            >
                              {t('recommend.downloadStop')}
                            </button>
                          </>
                        ) : status !== undefined && status.downloadedPath !== null ? (
                          <button type="button" className={css.pageBtn} onClick={() => openDownloaded(status.downloadedPath as string)}>
                            {t('recommend.saved')}: {status.downloadedPath}
                          </button>
                        ) : status !== undefined && status.skippedReason !== null ? (
                          // Keep a retry next to the reason: a failed attempt used
                          // to replace the whole action row, leaving the card with
                          // no way to try again after a single timeout.
                          <span className={css.recommendSkipped}>
                            {status.skippedReason}
                            <button type="button" className={css.pageBtn} onClick={() => download([toPick(cand)])}>
                              {t('recommend.downloadRetry')}
                            </button>
                          </span>
                        ) : cand.inLibrary !== undefined ? (
                          // Already owned: open the copy that is on disk instead of
                          // offering a download that would only land a duplicate.
                          <button
                            type="button"
                            className={css.pageBtn}
                            title={cand.inLibrary}
                            onClick={() => openDownloaded(cand.inLibrary as string)}
                          >
                            {t('recommend.inLibraryOpen')}
                          </button>
                        ) : (
                          <button type="button" className={css.pageBtn} onClick={() => download([toPick(cand)])}>
                            {t('recommend.downloadOne')}
                          </button>
                        )}
                        {hasAbstract && (
                          <button
                            type="button"
                            className={css.pageBtn}
                            onClick={() => setExpanded((prev) => ({ ...prev, [key]: !abstractOpen }))}
                          >
                            {abstractOpen ? t('recommend.abstractHide') : t('recommend.abstractShow')}
                          </button>
                        )}
                        <button
                          type="button"
                          className={css.pageBtn}
                          title={t('recommend.dismissHint')}
                          onClick={() => setSessions((prev) => dismissCandidate(prev, activeId, cand.id))}
                        >
                          {t('recommend.dismiss')}
                        </button>
                        <a className={css.recommendOpen} href={cand.url} target="_blank" rel="noreferrer">{t('recommend.openOnline')}</a>
                      </div>
                    </div>
                  )
                })}
                </div>
                <div className={css.aiActions}>
                  <button
                    type="button"
                    className={css.aiRunBtn}
                    disabled={session.selected.length === 0
                      || session.selected.some((id) => downloadingIds[downloadKey(activeId, id)] === true)}
                    onClick={downloadSelected}
                  >
                    {t('recommend.downloadSelected')} ({session.selected.length})
                  </button>
                  {session.dismissed.length > 0 && (
                    <button
                      type="button"
                      className={css.pageBtn}
                      onClick={() => setSessions((prev) => restoreDismissed(prev, activeId))}
                    >
                      {fill(t('recommend.restoreDismissed'), { n: session.dismissed.length })}
                    </button>
                  )}
                  {CANDIDATE_EXPORT_FORMATS.map((format) => (
                    <button
                      key={format}
                      type="button"
                      className={css.pageBtn}
                      title={t('recommend.exportHint')}
                      onClick={() => void exportBatch(format)}
                    >
                      {fill(t('recommend.export'), { format: t(EXPORT_LABEL_KEY[format]) })}
                    </button>
                  ))}
                </div>
              </>
            )}
          </>
        )}
        </>
        )}
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}
