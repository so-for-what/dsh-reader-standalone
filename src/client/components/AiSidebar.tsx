/**
 * AI assistant dialog: translate / ask / template-summarize / whole-notes
 * summarize, in a popup overlay instead of a resident panel so the PDF stage
 * keeps the space.
 *
 * The "ask" tab merges explain and question: leaving the input empty requests
 * a deep-read explanation of the current selection, typing a question sends
 * it to the model (with a scope picker). Every side of a round — the source
 * quote, the question (when any), and the streamed answer — is appended as a
 * turn in a chat list; a "reset context" button clears the whole thread back
 * to zero, and combined copy buttons compose the source quotes / the question-
 * answer pairs / everything. Multi-turn history (question + answer turns only,
 * capped at the last 12) is replayed through AskRequest.history so a follow-up
 * question remembers the previous rounds; each round's user message always
 * carries the current source passage itself.
 *
 * Reads the selection from the library store and streams the answer through
 * the /dsh-reader/ask SSE route. For question and template modes a scope
 * picker chooses selection / current page / page range / full text; the text
 * is extracted host-side (pdf.js) so the browser never parses whole documents.
 * A Stop button aborts the in-flight stream via AbortController.
 * @module dsh-reader/client/components/AiSidebar
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import type { AskMode, ModelOption, ReaderScope, ReaderTemplateKey, ReaderTemplateSet } from '../../core/types.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import type { ReaderLocaleKey } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'
import { useCollapsible } from '../use-collapsible.ts'
import {
  clearAiChatDraft,
  loadThreads,
  removeDocumentThreads,
  removeThreadEverywhere,
  renameThread,
  saveAiChatDraft,
  saveThreadHost,
  THREAD_SWITCHED,
  THREAD_UNSAVED,
  type AiChatTurn,
} from '../ai-chat-persist.ts'
import { countRounds, lastRoundOf, lastRoundText, mergeAskRun, newThreadId, threadTitle, type ChatThread } from '../../core/chat-history.ts'
import type { AskJobOwner } from '../../core/ask-jobs.ts'
import { askRunner, askSlotKey } from '../ask-runner.ts'
import { effortChoices, effortFromChoice, selectedEffortValue, supportsEffort } from '../effort-select.ts'
import { coupledModelSelect, groupModelsByProvider, modelKeyOf, modelLabel, MODEL_KEY_SEP, preferredModelKey, providerLabel } from '../model-select.ts'
import { MarkdownRenderer } from './MarkdownRenderer.tsx'
import {
  AUTO_OPEN_MIN_VIEWPORT,
  drawerWidthFor,
  nextPanelMode,
  panelModeLabelKey,
  railWidthFor,
  readDrawerOpen,
  type AiPanelMode,
} from '../ai-sidebar-mode.ts'

const MODE_KEY_SEP = '\u0000'

/**
 * Whether a mode+scope combination is bound to the in-page selection, i.e.
 * cannot proceed without a selection quote. Only 'translate' (a single-pass
 * translation of the selected passage) and an 'elaborate'/'question'/'template'
 * on the 'selection' scope read the in-page selection; full / page / range
 * scopes extract text (host-side) and never need a selection. This is the
 * source of truth shared by the run paths and the run-button gating, so a
 * "全文 + 空问题" 解读 can no longer be short-circuited into "先划选页面文字".
 */
export function isSelectionLimited(mode: AskMode, scope: ReaderScope): boolean {
  if (mode === 'translate') return true
  return scope === 'selection'
}

/** The single-shot modes (translate / template): one pass, no chat thread. */
export type SingleShotTab = Extract<AskMode, 'translate' | 'template'>

/**
 * Resolve which scope one single-shot run actually acts on and whether it is
 * bound to the in-page selection. The run paths used to hardcode a
 * 'selection' reliance, which forced a 全文 / 整页 / 页码范围 template ask into
 * 先划选页面文字 even though host-side extraction succeeds. Pure + exported so
 * every run path and the regression test share one decision.
 */
export function resolveSingleShotScope(
  tab: SingleShotTab,
  scope: ReaderScope,
): { effectiveScope: ReaderScope; reliesOnSelection: boolean } {
  const effectiveScope: ReaderScope = scope
  return { effectiveScope, reliesOnSelection: isSelectionLimited(tab, effectiveScope) }
}

/** When rendering a source turn, how many characters are previewed (the full
 *  text is kept for copy / history). */
const SCOPE_PREVIEW_CHARS = 180

/** History replay cap: the last N question/answer turns are re-sent. */
const HISTORY_TURN_LIMIT = 12

/**
 * How long the sidebar waits before pushing the thread to the host chat store.
 * A streaming answer rewrites the thread on every chunk, so the host write is
 * debounced (the synchronous localStorage mirror is still written immediately);
 * the timer is flushed at round boundaries and on unmount, so the tail of a
 * conversation is never lost.
 */
const HISTORY_SAVE_DEBOUNCE_MS = 700

/**
 * Human label helpers live in `model-select.ts` (one decision shared by every
 * AI panel); re-exported here for existing importers.
 */
export { modelLabel, providerLabel } from '../model-select.ts'

/** Preset summarization lenses shown in the template grid — research-paper set. */
const PAPER_TEMPLATES: readonly { key: ReaderTemplateKey; labelKey: ReaderLocaleKey }[] = [
  { key: 'background', labelKey: 'ai.tpl.background' },
  { key: 'motivation', labelKey: 'ai.tpl.motivation' },
  { key: 'progress', labelKey: 'ai.tpl.progress' },
  { key: 'method', labelKey: 'ai.tpl.method' },
  { key: 'experiment', labelKey: 'ai.tpl.experiment' },
  { key: 'contribution', labelKey: 'ai.tpl.contribution' },
  { key: 'limitation', labelKey: 'ai.tpl.limitation' },
  { key: 'insight', labelKey: 'ai.tpl.insight' },
]

/** Preset summarization lenses — survey / review / tutorial set. */
const SURVEY_TEMPLATES: readonly { key: ReaderTemplateKey; labelKey: ReaderLocaleKey }[] = [
  { key: 'survey_background', labelKey: 'ai.tpl.surveyBackground' },
  { key: 'survey_scope', labelKey: 'ai.tpl.surveyScope' },
  { key: 'survey_taxonomy', labelKey: 'ai.tpl.surveyTaxonomy' },
  { key: 'survey_lineage', labelKey: 'ai.tpl.surveyLineage' },
  { key: 'survey_comparison', labelKey: 'ai.tpl.surveyComparison' },
  { key: 'survey_trends', labelKey: 'ai.tpl.surveyTrends' },
  { key: 'survey_challenges', labelKey: 'ai.tpl.surveyChallenges' },
  { key: 'survey_gap', labelKey: 'ai.tpl.surveyGap' },
  { key: 'survey_insight', labelKey: 'ai.tpl.surveyInsight' },
]

/** Which template set a key belongs to (mirrors host member templateSetOf). */
export function templateSetOf(key: ReaderTemplateKey | undefined): ReaderTemplateSet {
  if (key !== undefined && key.startsWith('survey_')) return 'survey'
  return 'paper'
}

/** Scope choices in the sidebar dropdown order. */
const SCOPE_OPTIONS: readonly { value: ReaderScope; labelKey: ReaderLocaleKey }[] = [
  { value: 'selection', labelKey: 'ai.scope.selection' },
  { value: 'page', labelKey: 'ai.scope.page' },
  { value: 'range', labelKey: 'ai.scope.range' },
  { value: 'full', labelKey: 'ai.scope.full' },
]

/** Clamp a raw string to a valid 1-based page number. */
function parsePage(raw: string, max: number): number {
  const value = Number.parseInt(raw, 10)
  if (Number.isNaN(value)) return 1
  return Math.min(Math.max(value, 1), Math.max(max, 1))
}

/** The top-level operation tabs of the dialog. */
export type AiTab = 'translate' | 'ask' | 'template' | 'summarize'

/** One line of the ask conversation: the source quote, a question, or an
 *  answer. The scope's full text is kept in `text`; only rendering previews
 *  a truncated form. Shares the persisted shape so the thread survives dialog
 *  close / reload (see ai-chat-persist.ts). */
type ChatTurnItem = AiChatTurn

/** Turn tag label keys. */
const TURN_TAG: Record<ChatTurnItem['kind'], ReaderLocaleKey> = {
  scope: 'ai.turn.scope',
  question: 'ai.turn.question',
  answer: 'ai.turn.answer',
}

/** A small unique id for each appended turn. */
function turnId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/**
 * The Q&A history replayed when regenerating the answer turn `turnIdToFind`:
 * every earlier question/answer, never the round being regenerated itself.
 * The whole round is walked back from the failed answer to its leading scope
 * turn, so both the (empty or partial) failed answer AND its duplicate
 * question stay out of the replayed history — a regenerate is then "the same
 * question, answered again" instead of silently turning into a follow-up
 * round. Caps at HISTORY_TURN_LIMIT exactly like the normal run path. Pure +
 * exported for the regression test.
 */
function qaHistory(turns: readonly ChatTurnItem[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  return turns
    .filter((turn) => turn.kind === 'question' || turn.kind === 'answer')
    .slice(-HISTORY_TURN_LIMIT)
    .map((turn) => ({
      role: (turn.kind === 'question' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: turn.text,
    }))
}

export function historyBeforeTurn(
  turns: readonly ChatTurnItem[],
  turnIdToFind: string,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const index = turns.findIndex((turn) => turn.id === turnIdToFind)
  if (index === -1) return qaHistory(turns)
  // Walk back to the start of the round being regenerated (its leading scope
  // turn, or the thread head for a malformed thread).
  let start = index
  while (start > 0 && turns[start - 1].kind !== 'scope') start -= 1
  return qaHistory(turns.slice(0, start))
}

export interface AiSidebarProps {
  store: LibraryStore
  /** Whether the dialog is visible. */
  open: boolean
  /** Close the dialog. */
  onClose: () => void
  /**
   * Layout mode: 'dialog' keeps the centered modal; 'drawer' docks the panel
   * against the right edge of the reader view with an inline collapse handle,
   * so the PDF stays readable while asking. The reader view persists the pick.
   */
  mode?: AiPanelMode
  /** Request switching the layout mode (handled by the reader view). */
  onModeChange?: (mode: AiPanelMode) => void
}

/** AI reading assistant popup. */
export function AiSidebar({ store, open, onClose, mode = 'drawer', onModeChange }: AiSidebarProps): JSX.Element | null {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const apiRef = useRef<ReaderApi | null>(null)
  apiRef.current ??= new ReaderApi()

  const [models, setModels] = useState<ModelOption[]>([])
  const [modelKey, setModelKey] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState<string | undefined>(undefined)
  const [tab, setTab] = useState<AiTab>('translate')
  const [scope, setScope] = useState<ReaderScope>('selection')
  const [templateKey, setTemplateKey] = useState<ReaderTemplateKey>('background')
  const [templateSet, setTemplateSet] = useState<ReaderTemplateSet>('paper')
  const [rangeFromText, setRangeFromText] = useState('1')
  const [rangeToText, setRangeToText] = useState('1')
  const [targetLang, setTargetLang] = useState<'zh' | 'en'>('zh')
  const [question, setQuestion] = useState('')
  const [turns, setTurns] = useState<ChatTurnItem[]>([])
  const [extracting, setExtracting] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  /** A local failure (validation, text extraction) — never a model failure:
   *  those arrive through the run's slot below. */
  const [error, setError] = useState<string | null>(null)
  /** Seconds since the current run started; ticks while loading so the answer
   *  turn can show "已等待 N 秒" during the model's silent first-token phase. */
  const [waited, setWaited] = useState(0)
  /** Rounds restored from the long-term host store on open (null = nothing
   *  restored). Drives the one-line "已恢复 N 轮历史对话" hint so a resumed
   *  conversation is visibly a resumed one. */
  const [restoredNote, setRestoredNote] = useState<number | null>(null)
  /** Whether the newest thread reached the host store (false = this browser
   *  only, e.g. the request failed). Surfaced so a valued conversation is
   *  never silently believed to be saved. */
  const [historyStored, setHistoryStored] = useState(true)
  /** Id of the conversation currently shown ('' = a fresh, unsaved thread). */
  const [activeThreadId, setActiveThreadId] = useState('')
  /** Every stored conversation of the current document, newest first. */
  const [docThreads, setDocThreads] = useState<ChatThread[]>([])
  /** The stored thread being renamed (id), or null when the rename box is shut. */
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')

  // ── background generation slots ───────────────────────────────────────────
  // Every generation lives in a host run, and this component only reads the
  // slot it belongs to: one per ask conversation, one per single-shot mode.
  // That is the whole "decouple the modes" change — a run in 模版 can neither
  // disable 提问 nor take its regenerate target, and neither one dies when this
  // dialog closes (ask-runner keeps following them from module scope).
  useSyncExternalStore(askRunner.subscribe, askRunner.getVersion)
  const docRel = state.selected ?? ''
  const askKey = askSlotKey(state.root, docRel, { tab: 'ask', threadId: activeThreadId, answerTurnId: '' })
  const askSlot = askRunner.slot(askKey)
  const singleKind = tab === 'ask' ? 'translate' : tab
  const singleKey = askSlotKey(state.root, docRel, { tab: 'single', kind: singleKind })
  const singleSlot = askRunner.slot(singleKey)
  const slot = tab === 'ask' ? askSlot : singleSlot
  /** This tab is generating (not "some tab somewhere is"). */
  const loading = slot !== null && slot.status === 'running'
  const streamingId = loading && slot?.owner.tab === 'ask' ? slot.owner.answerTurnId : null
  const note = loading ? slot?.note ?? null : null
  const stopped = slot?.status === 'stopped'
  const output = singleSlot?.text ?? ''
  /** Chain-of-thought so far, shown as progress while the answer is still empty.
   *  Reasoning models send this for a long time before their first answer token
   *  (79s measured on a full-text question), so without it the bubble looks
   *  dead for over a minute. Read from the slot whenever it exists — not only
   *  while `loading` — so the collapsible trace stays available after the run
   *  settles (a completed answer is exactly when the user wants to look back).
   *  The live "thinking…" *counter* still keys off `loading` below. */
  const thinking = slot?.reasoning ?? ''
  /**
   * The model produced nothing: worth saying, and worth a retry.
   *
   * `stopped` counts too. A run that was stopped (or torn down by a host
   * restart, which persists `running` as `stopped`) with zero text used to show
   * a completely empty bubble: `emptyResult` only covered `done`, and `stopped`
   * rendered nothing but the small "已停止" tag. That is precisely the state the
   * user saw after pressing stop on a 79-second silent first token, and it reads
   * as "no answer at all" with no hint about what to do.
   */
  const emptyResult = slot !== null
    && (slot.status === 'done' || slot.status === 'stopped')
    && slot.text.trim() === ''
  const shownError = error ?? slot?.error ?? (emptyResult ? t('ai.emptyAnswer') : null)

  /** Ask-conversation scroll region: new turns stick to the bottom while the
   *  user is near it, but scrolling up to read history is never yanked back. */
  const chatRef = useRef<HTMLDivElement | null>(null)
  const stickBottomRef = useRef(true)
  const scrollChatToBottom = useCallback((): void => {
    const el = chatRef.current
    if (el !== null && stickBottomRef.current) el.scrollTop = el.scrollHeight
  }, [])
  const onChatScroll = useCallback((): void => {
    const el = chatRef.current
    if (el !== null) stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }, [])

  /** Whether the ask composer toolbar (copy/reset + input) is collapsed to
   *  give the conversation more room. */
  const { open: composerOpen, toggle: toggleComposer } = useCollapsible('dsh.reader.aiComposerOpen', true)

  /** Whether the single-shot output toolbar (md hint + copy) is expanded. */
  const { open: outputToolsOpen, toggle: toggleOutputTools } = useCollapsible('dsh.reader.aiOutputToolsOpen', true)

  /** Drag-resize + fullscreen for this popup; size is remembered per dialog. */
  const dialogSizing = useDialogSizing('dsh-reader:ai-dialog-size')

  // ── drawer layout state (mode = 'drawer') ─────────────────────────────────
  // Viewport drives the drawer's resolved width; the open/collapsed preference
  // persists per browser (small windows default collapsed so the drawer never
  // covers the whole stage on first visit).
  const [viewport, setViewport] = useState<number>(typeof window !== 'undefined' ? window.innerWidth : 1200)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const update = (): void => setViewport(window.innerWidth)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true
    let raw: string | null = null
    try { raw = localStorage.getItem('dsh.reader.aiDrawerOpen') } catch { /* in-memory fallback */ }
    return readDrawerOpen(raw, window.innerWidth > AUTO_OPEN_MIN_VIEWPORT)
  })
  const setDrawerOpenPersist = useCallback((next: boolean): void => {
    setDrawerOpen(next)
    try { localStorage.setItem('dsh.reader.aiDrawerOpen', next ? '1' : '0') } catch { /* best-effort */ }
  }, [])

  // Escape collapses the drawer first, closes the panel on a second press.
  useEffect(() => {
    if (!open || mode !== 'drawer') return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (drawerOpen) setDrawerOpenPersist(false)
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, mode, drawerOpen, setDrawerOpenPersist, onClose])

  // Opening the panel (any entry: toolbar, selection toolbar, ESC-rail reopen)
  // expands a collapsed drawer — the user just asked for it.
  const prevOpenRef = useRef(false)
  useEffect(() => {
    if (open && !prevOpenRef.current && mode === 'drawer') setDrawerOpenPersist(true)
    prevOpenRef.current = open
  }, [open, mode, setDrawerOpenPersist])


  // Snapshot of the selection taken the moment the dialog opens. The PDF stage
  // dismisses its selection toolbar on any outside click (including clicks
  // inside this overlay), which clears the store's selectionQuote — so the
  // dialog pins the text it saw at open time instead of tracking a store field
  // that the stage keeps clearing under it.
  const [snapshotQuote, setSnapshotQuote] = useState('')

  useEffect(() => {
    let cancelled = false
    void apiRef.current!.listModels().then((list) => {
      if (cancelled) return
      setModels(list)
      setModelKey(preferredModelKey(list))
    })
    return () => { cancelled = true }
  }, [])

  // The model under the current model key (drives the thinking-intensity menu
  // and the effective effort forwarded to the host).
  const currentModel = models.find((model) => modelKeyOf(model) === modelKey)
  const reasoning = currentModel?.reasoning
  // The coupled provider→model selects derive from the same key the run path
  // persists; see coupledModelSelect for the stale-draft fallbacks.
  const modelCoupling = coupledModelSelect(models, modelKey)
  const modelCouplingGroups = groupModelsByProvider(models)
  // A stored effort must belong to the current model's own menu — a pick made
  // on another model must never leak into a request. `selectedEffortValue`
  // then resolves what the <select> should show.
  const supportedEffort = reasoningEffort !== undefined && reasoning !== undefined
    && (reasoning.efforts.some((effort) => effort.id === reasoningEffort) || reasoning.defaultEffort === reasoningEffort)
    ? reasoningEffort
    : undefined
  const effortSupported = supportsEffort(currentModel)
  const effortOptions = effortChoices(reasoning, t('ai.effort.default'))

  // When the selected model changes, re-anchor the effort to that model's own
  // default (the draft restore sets model+effort together, and a pick that is
  // still valid for the new model is left alone).
  useEffect(() => {
    if (!open || models.length === 0) return
    const next = models.find((model) => modelKeyOf(model) === modelKey)
    if (next?.reasoning === undefined) { setReasoningEffort(undefined); return }
    const valid = reasoningEffort !== undefined && (
      next.reasoning.efforts.some((effort) => effort.id === reasoningEffort)
      || next.reasoning.defaultEffort === reasoningEffort
    )
    if (!valid) setReasoningEffort(undefined)
  }, [open, modelKey, models, reasoningEffort])

  // Re-anchor the page range to the currently shown page when the dialog opens.
  useEffect(() => {
    if (!open) return
    const page = String(state.pageTextNum || 1)
    setRangeFromText(page)
    setRangeToText(page)
    if (tab === 'template') setScope('full')
  }, [open, state.pageTextNum, tab])

  // Keep the mode switch coherent: template defaults to whole-document,
  // translate always acts on the selection.
  useEffect(() => {
    if (tab === 'template') setScope('full')
    else if (tab === 'translate') setScope('selection')
  }, [tab])

  // Closing this dialog aborts nothing: the generation is a host run, so the
  // panel closing stops *watching* it, not doing it (see ask-runner.ts). The
  // old behaviour — `!open → abortRef.abort()` — is exactly what the user
  // reported as "关掉窗口生成就没了".

  // Re-attach to whatever the host is still running for this document — and
  // pick up the runs that finished while this panel was closed. This is the
  // other half of "关掉窗口不中断": the answer, and the regenerate button that
  // goes with it, are recovered from the run rather than from component memory.
  useEffect(() => {
    if (!open || state.root === '' || state.selected === null) return
    void askRunner.resume(state.root, state.selected)
  }, [open, state.root, state.selected])

  // Streamed answer text lands in its turn: the thread (and the save path that
  // follows it) stays the single source of what the conversation says, while
  // the run stays the single source of what it is producing.
  useEffect(() => {
    if (askSlot === null || askSlot.owner.tab !== 'ask') return
    const round = {
      answerTurnId: askSlot.owner.answerTurnId,
      text: askSlot.request.text,
      question: askSlot.request.question,
      answer: askSlot.text,
    }
    // `mergeAskRun` returns the same array when nothing changed, so a settled
    // slot does not re-render this component forever.
    setTurns((previous) => mergeAskRun(previous, round, turnId))
  }, [askSlot?.owner, askSlot?.text, askSlot?.status, askSlot?.request])

  // Elapsed-seconds ticker for the current generation. A reasoning model can
  // sit for tens of seconds before its first visible token (the school gateway
  // routinely needs 20-45s on a whole-paper context); without a ticking counter
  // the answer turn looks like a dead request — the exact shape of the
  // "提问一直吐不出答案，停在生成中…" report.
  useEffect(() => {
    if (!loading) return
    setWaited(0)
    const started = Date.now()
    const timer = window.setInterval(() => { setWaited(Math.floor((Date.now() - started) / 1000)) }, 1000)
    return () => { window.clearInterval(timer) }
  }, [loading])

  // Snapshot the selection when the dialog opens; do NOT re-sync from the
  // store's selectionQuote afterwards (the stage clears it on outside clicks).
  useEffect(() => {
    if (open) setSnapshotQuote(state.selectionQuote ?? '')
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // Restore the persisted ask thread for the CURRENT document — from the host
  // store first (long-term, survives cleared browser caches) and the local
  // mirror as a fallback. Runs whenever the dialog is open with a valid
  // document and no live conversation, so it covers both "reopen on the same
  // paper" and "open first, then select the paper" orders. A thread belonging
  // to another document is never touched, so reading another paper never
  // clobbers this one's conversation.
  const restoredDocRef = useRef('')
  /** Pending debounced host write (see the save effect below). */
  const historyTimerRef = useRef<number | null>(null)

  /**
   * The document AND conversation line the live `turns` belong to, plus the
   * newest snapshot of that thread. Selection can change while a conversation
   * is on screen (open paper A, ask, then click paper B in the tree) — the
   * turns still hold A's conversation at that instant, so every save path must
   * consult this ref instead of `state.selected`, or A's thread would be filed
   * under B. `id` is the line's identity: a document may own several, and `id`
   * (not the document) is what the store keys a thread by.
   */
  const ownedThreadRef = useRef<{ key: string; id: string; thread: ChatThread | null }>({ key: '', id: '', thread: null })

  /** The doc key of the document currently open ('' when none). */
  const currentDocKey = state.root !== '' && state.selected !== null ? `${state.root}\u0000${state.selected}` : ''

  /** Mint the next line id for a new conversation. */
  const mintThreadId = useCallback((): string => newThreadId(Date.now(), Math.random()), [])

  /** Push the current thread to the host store now (debounce flush). */
  const flushThreadToHost = useCallback((): void => {
    const owned = ownedThreadRef.current.thread
    if (owned === null || owned.turns.length === 0 || owned.root === '' || owned.selected === '') return
    void saveThreadHost(apiRef.current!, owned.root, owned).then((stored) => { setHistoryStored(stored) })
  }, [])

  /** Persist the visible line synchronously (mirror) and await the host write. */
  const persistOwnedThread = useCallback(async (): Promise<void> => {
    const owned = ownedThreadRef.current.thread
    if (owned === null || owned.turns.length === 0) return
    saveAiChatDraft(owned)
    const stored = await saveThreadHost(apiRef.current!, owned.root, owned)
    setHistoryStored(stored)
  }, [])

  // Restore the stored conversations of the CURRENT document — from the host
  // store first (long-term, survives cleared browser caches) and the local
  // mirror as a fallback. A document may hold several lines; the one that was
  // active last time comes back on screen, the rest fill the session picker.
  // Runs whenever the dialog is open with a valid document and no live
  // conversation, covering both "reopen on the same paper" and "open first,
  // then select the paper" orders.
  useEffect(() => {
    if (!open) return
    if (turns.length > 0) return // a live conversation already exists
    const currentRoot = state.root
    const currentSelected = state.selected
    if (currentRoot === '' || currentSelected === null) return
    const docKey = `${currentRoot}\u0000${currentSelected}`
    if (restoredDocRef.current === docKey) return // already tried for this doc
    restoredDocRef.current = docKey
    let cancelled = false
    void loadThreads(apiRef.current!, currentRoot, currentSelected).then(({ threads, activeId, source }) => {
      if (cancelled) return
      setDocThreads(threads)
      if (threads.length === 0) return
      const active = threads.find((thread) => thread.id === activeId) ?? threads[0]!
      // A newer selection/thread may have landed while the request was in
      // flight; never overwrite what the user is looking at now.
      setTurns((current) => {
        if (current.length > 0) return current
        setModelKey(active.modelKey)
        setTargetLang(active.targetLang)
        setReasoningEffort(active.reasoningEffort)
        // The restored turns belong to THIS document AND this line, so record
        // the ownership before anything else can save them somewhere else.
        ownedThreadRef.current = {
          key: docKey,
          id: active.id,
          thread: { ...active, root: currentRoot, selected: currentSelected },
        }
        setActiveThreadId(active.id)
        return active.turns
      })
      setRestoredNote(source === 'host' ? countRounds(active) : null)
    })
    return () => { cancelled = true }
  }, [open, state.root, state.selected, turns.length])

  // Switching documents while a conversation is on screen: the turns still in
  // state belong to the PREVIOUS paper, so file them back under that paper and
  // start the new one clean (its own stored lines are then restored by the
  // effect above). Without this, asking about A and then opening B would file
  // A's conversation under B — the exact "reading another paper loses my
  // thread" failure this feature exists to remove.
  useEffect(() => {
    const currentRoot = state.root
    const currentSelected = state.selected
    if (currentRoot === '' || currentSelected === null) return
    const docKey = `${currentRoot}\u0000${currentSelected}`
    const owned = ownedThreadRef.current
    if (owned.key === '' || owned.key === docKey) return
    // Cancel the pending write first: it is addressed to the old document.
    if (historyTimerRef.current !== null) {
      window.clearTimeout(historyTimerRef.current)
      historyTimerRef.current = null
    }
    if (owned.thread !== null && owned.thread.turns.length > 0) {
      saveAiChatDraft(owned.thread)
      void saveThreadHost(apiRef.current!, owned.thread.root, owned.thread).then((stored) => { setHistoryStored(stored) })
    }
    ownedThreadRef.current = { key: THREAD_SWITCHED, id: '', thread: null }
    restoredDocRef.current = ''
    setTurns([])
    setDocThreads([])
    setActiveThreadId('')
    setRestoredNote(null)
    // Nothing about the *runs* is reset here: a document switch changes which
    // slots this dialog reads, it does not end anything (see ask-runner).
  }, [state.root, state.selected])

  // Persist the ask thread whenever it changes, always under the document AND
  // line it actually belongs to. Two layers, on purpose:
  //   * the localStorage mirror is written synchronously on every change (cheap,
  //     and it is what makes a reopen paint instantly);
  //   * the host write is *debounced*, because a streaming answer mutates this
  //     thread dozens of times a second and a per-chunk POST would hammer the
  //     server with whole-thread rewrites.
  // The debounce is flushed at every round boundary (stream end) and on
  // unmount, so nothing is left unwritten when it matters.
  //
  // The save is deliberately not gated on `open`: turns is only ever mutated
  // while the dialog is open, so saving on every change (including right at a
  // close/unmount frame) never drops the last round.
  useEffect(() => {
    if (turns.length === 0) return
    if (state.root === '' || state.selected === null) return
    const docKey = `${state.root}\u0000${state.selected}`
    // Ownership is claimed where turns are *created* (a finished restore, a
    // picked line, or the moment a new round is committed in runAsk) — never
    // inferred here. Inferring it from `state.selected` is exactly what would
    // file paper A's leftover conversation under paper B right after a switch.
    const owned = ownedThreadRef.current
    if (owned.key !== docKey || owned.id === '') return
    const thread: ChatThread = {
      id: owned.id,
      root: state.root,
      selected: state.selected,
      modelKey,
      targetLang,
      turns,
      reasoningEffort,
    }
    ownedThreadRef.current = { key: docKey, id: owned.id, thread }
    saveAiChatDraft(thread)
    if (historyTimerRef.current !== null) window.clearTimeout(historyTimerRef.current)
    historyTimerRef.current = window.setTimeout(() => {
      historyTimerRef.current = null
      flushThreadToHost()
    }, HISTORY_SAVE_DEBOUNCE_MS)
  }, [turns, modelKey, targetLang, reasoningEffort, state.root, state.selected, flushThreadToHost])

  // Keep the session picker's titles/round counts current as the answer streams
  // in: the row for the active line reflects the newest snapshot.
  useEffect(() => {
    const owned = ownedThreadRef.current
    if (owned.key === '' || owned.key === THREAD_SWITCHED || owned.id === '' || owned.thread === null) return
    setDocThreads((previous) => {
      const next = previous.filter((thread) => thread.id !== owned.id)
      return [owned.thread!, ...next]
    })
  }, [turns])

  // A finished generation is the moment the answer becomes worth keeping, so
  // flush the pending host write right away instead of waiting out the timer.
  useEffect(() => {
    if (loading) return
    if (historyTimerRef.current === null) return
    window.clearTimeout(historyTimerRef.current)
    historyTimerRef.current = null
    flushThreadToHost()
  }, [loading, flushThreadToHost])

  // Flush once more right before unmount (closing the whole reader view
  // unmounts this dialog), so the very last streamed chunk reaches the host
  // store too — the synchronous mirror write above covers the offline case.
  useEffect(
    () => () => {
      if (historyTimerRef.current !== null) {
        window.clearTimeout(historyTimerRef.current)
        historyTimerRef.current = null
      }
      const owned = ownedThreadRef.current.thread
      if (owned === null || owned.turns.length === 0 || owned.root === '' || owned.selected === '') return
      void saveThreadHost(apiRef.current!, owned.root, owned)
    },
    [],
  )

  // Keep the newest answer in view while streaming new turns; history is a
  // single scrollable list (see `.aiChat`), so earlier rounds never squat over
  // the latest answer.
  useEffect(() => {
    if (turns.length === 0) return
    scrollChatToBottom()
  }, [turns, streamingId, scrollChatToBottom])

  const quote = snapshotQuote !== '' ? snapshotQuote : (state.selectionQuote ?? '')
  const selectedRel = state.selected ?? ''
  const isPdf = selectedRel.toLowerCase().endsWith('.pdf')
  const isMd = selectedRel.toLowerCase().endsWith('.md')

  /**
   * Stop this tab's generation.
   *
   * It stops the *host run*, not a local subscription: leaving it running would
   * keep burning quota behind a button that says 已停止.
   */
  const stop = useCallback((): void => {
    void askRunner.stop(tab === 'ask' ? askKey : singleKey)
  }, [tab, askKey, singleKey])

  const copyToClipboard = useCallback(async (text: string, key: string): Promise<void> => {
    if (text === '') return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(null), 1500)
    } catch {
      // Clipboard API may be unavailable; keep the button harmless.
    }
  }, [])

  /** Resolved scope text; text is '' only when a scope needs no extraction. */
  type ResolveResult = { text: string; error?: string }

  /** Whole-file text for markdown notes (no page model). */
  const fetchWholeFile = async (): Promise<ResolveResult> => {
    if (state.root === '' || state.selected === null) return { text: '', error: 'no pdf open' }
    try {
      return { text: await apiRef.current!.fetchText(state.root, state.selected) }
    } catch (caught) {
      return { text: '', error: caught instanceof Error ? caught.message : String(caught) }
    }
  }

  const resolveText = async (forScope: ReaderScope): Promise<ResolveResult> => {
    if (forScope === 'selection') return { text: quote }
    if (state.root === '' || state.selected === null) return { text: '', error: 'no pdf open' }
    if (isMd) return await fetchWholeFile()
    if (forScope === 'page') {
      if (state.pageText !== null && state.pageText !== '') return { text: state.pageText }
      const from = state.pageTextNum || 1
      const result = await apiRef.current!.extractText(state.root, state.selected, from, from)
      if (!result.ok) return { text: '', error: result.error.message }
      if (result.value.text === '') return { text: '', error: t('ai.needExtract') }
      return { text: result.value.text }
    }
    const rangeMax = Math.max(state.totalPages, 1)
    if (forScope === 'range') {
      const from = parsePage(rangeFromText, rangeMax)
      const to = parsePage(rangeToText, rangeMax)
      if (to < from) return { text: '', error: 'invalid page range' }
      const result = await apiRef.current!.extractText(state.root, state.selected, from, to)
      if (!result.ok) return { text: '', error: result.error.message }
      if (result.value.text === '') return { text: '', error: t('ai.needExtract') }
      return { text: result.value.text }
    }
    const result = await apiRef.current!.extractText(state.root, state.selected, 1, rangeMax)
    if (!result.ok) return { text: '', error: result.error.message }
    if (result.value.text === '') return { text: '', error: t('ai.needExtract') }
    return { text: result.value.text }
  }

  const historyTurns = (): Array<{ role: 'user' | 'assistant'; content: string }> => (
    turns
      .filter((turn) => turn.kind === 'question' || turn.kind === 'answer')
      .slice(-HISTORY_TURN_LIMIT)
      .map((turn) => ({
        role: (turn.kind === 'question' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: turn.text,
      }))
  )

  /**
   * Run one round of the ask chat: explain (blank input) or question with a
   * chosen scope.
   *
   * The round's turns are committed locally (so the user's own words appear at
   * once and the conversation stays the display source of truth), and the
   * generation itself is handed to the host — which is why closing this dialog
   * mid-answer no longer loses it.
   */
  const runAsk = async (): Promise<void> => {
    if (modelKey === '' || loading || extracting) return
    const trimmedQuestion = question.trim()
    const effectiveMode: Extract<AskMode, 'elaborate' | 'question'> = trimmedQuestion === '' ? 'elaborate' : 'question'
    // The scope picker is the single source of truth for both modes: an
    // "elaborate" (blank-question deep-read) honors a user-chosen
    // full/range/page scope and only falls back to the selection when the
    // scope is 'selection'. Forcing it to 'selection' before used to make a
    // "全文 / 整页 / 页码范围" deep-read behave as if no selection existed.
    const effectiveScope: ReaderScope = scope
    const sep = modelKey.indexOf(MODE_KEY_SEP)
    const provider = modelKey.slice(0, sep)
    const model = modelKey.slice(sep + 1)
    const effectiveEffort = effortFromChoice(selectedEffortValue(reasoning, supportedEffort))
    setError(null)
    try {
      if (!isSelectionLimited(effectiveMode, effectiveScope)) setExtracting(true)
      const selectionBound = isSelectionLimited(effectiveMode, effectiveScope)
      const resolved = selectionBound
        // A live selection wins; otherwise the follow-up continues on the
        // passage the previous round was asked about.
        ? { text: quote !== '' ? quote : previousSource }
        : await resolveText(effectiveScope)
      if (resolved.text === '') {
        // A selection-bound mode reports "select first"; any full/page/range
        // scope must never be mislabeled as needing an in-page selection, even
        // when extraction itself failed (that is a needExtract-style error).
        if (isSelectionLimited(effectiveMode, effectiveScope)) setError(t('ai.selectFirst'))
        else setError(resolved.error ?? t('ai.needExtract'))
        return
      }
      const scopeTurn: ChatTurnItem = { id: turnId(), kind: 'scope', text: resolved.text }
      const questionTurn: ChatTurnItem | null = effectiveMode === 'question'
        ? { id: turnId(), kind: 'question', text: trimmedQuestion }
        : null
      const answerTurn: ChatTurnItem = { id: turnId(), kind: 'answer', text: '' }
      // Claim ownership for the document the user is actually asking about, so
      // a conversation started right after a switch is filed under the new
      // paper while the previous one stays in its own slot.
      if (state.root !== '' && state.selected !== null) {
        const docKey = `${state.root}\u0000${state.selected}`
        const owned = ownedThreadRef.current
        if (owned.key !== docKey || owned.id === '') {
          const id = owned.key === docKey && owned.id !== '' ? owned.id : mintThreadId()
          ownedThreadRef.current = { key: docKey, id, thread: null }
          setActiveThreadId(id)
        }
      }
      setTurns((previous) => [...previous, scopeTurn, ...(questionTurn !== null ? [questionTurn] : []), answerTurn])
      setQuestion('')
      await askRunner.run({
        cwd: state.root,
        pdf: state.selected ?? '',
        owner: { tab: 'ask', threadId: ownedThreadRef.current.id, answerTurnId: answerTurn.id },
        request: {
          provider,
          model,
          mode: effectiveMode,
          text: resolved.text,
          targetLang,
          question: effectiveMode === 'question' ? trimmedQuestion : undefined,
          scope: effectiveScope,
          reasoningEffort: effectiveEffort,
          history: historyTurns(),
        },
      })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setExtracting(false)
    }
  }

  /** Run one single-shot generation outside the ask chat (translate /
   *  template / whole-notes summarize) as a host run of its own slot. */
  const runSingle = async (): Promise<void> => {
    if (modelKey === '' || loading || extracting) return
    const sep = modelKey.indexOf(MODE_KEY_SEP)
    const provider = modelKey.slice(0, sep)
    const model = modelKey.slice(sep + 1)
    const effectiveEffort = effortFromChoice(selectedEffortValue(reasoning, supportedEffort))
    setError(null)
    try {
      if (tab === 'summarize') {
        if (state.root === '' || state.selected === null) {
          setError('no pdf open')
          return
        }
        // The host builds this request from the PDF's own annotations (and
        // writes the summary file when the run settles), so the panel only
        // says which document it means.
        await askRunner.runSummarize({
          cwd: state.root,
          pdf: state.selected,
          provider,
          model,
          reasoningEffort: effectiveEffort,
        })
        return
      }

      const singleMode: SingleShotTab = tab === 'template' ? 'template' : 'translate'
      // "Full / page / range" scopes never need an in-page selection, even for
      // the template lens. resolveSingleShotScope keeps the user's scope and
      // only makes template act on the in-page quote when the scope IS
      // 'selection' — the run path used to hardcode a 'selection' reliance, so
      // a 全文 template ask was short-circuited into 先划选页面文字. The
      // translate tab already forces scope='selection' via the mode effect, so
      // its behavior is unchanged.
      const { effectiveScope, reliesOnSelection } = resolveSingleShotScope(singleMode, scope)
      if (!reliesOnSelection && effectiveScope !== 'selection') setExtracting(true)
      const resolved = reliesOnSelection
        ? { text: quote !== '' ? quote : previousSource }
        : await resolveText(effectiveScope)
      if (resolved.text === '') {
        if (effectiveScope === 'selection') setError(t('ai.selectFirst'))
        else setError(resolved.error ?? t('ai.needExtract'))
        return
      }
      await askRunner.run({
        cwd: state.root,
        pdf: state.selected ?? '',
        owner: { tab: 'single', kind: singleMode },
        request: {
          provider,
          model,
          mode: singleMode,
          text: resolved.text,
          targetLang,
          scope: effectiveScope,
          template: singleMode === 'template' ? templateKey : undefined,
          reasoningEffort: effectiveEffort,
        },
      })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setExtracting(false)
    }
  }

  // Run must be a plain per-render function, NOT a useCallback keyed only on
  // [tab]: runAsk/runSingle are re-created every render with the latest state,
  // so a memoized `run` would keep calling the FIRST render's runAsk — where a
  // user-chosen 全文/当前页/页码范围 scope is still seen as 'selection', and a
  // legitimate full-text/range ask gets mislabeled as 先划选页面文字.
  const run = (): void => {
    if (tab === 'ask') void runAsk()
    else void runSingle()
  }

  /**
   * Reset the per-line scratch state (shared by every line-switching action).
   *
   * Deliberately does NOT touch the generation: switching conversation line (or
   * document) leaves the host run alone, and each line has its own slot to come
   * back to.
   */
  const clearRunState = useCallback((): void => {
    setQuestion('')
    setError(null)
    setCopiedKey(null)
    setRestoredNote(null)
    setHistoryStored(true)
    setRenamingId(null)
    if (historyTimerRef.current !== null) {
      window.clearTimeout(historyTimerRef.current)
      historyTimerRef.current = null
    }
  }, [])

  /** Start a fresh conversation line on the current document, keeping the old
   *  one archived. The new line gets its id immediately so the first round can
   *  be filed under it; nothing is written to the store until it has turns. */
  const startNewThread = useCallback((): void => {
    if (loading) return
    void persistOwnedThread()
    clearRunState()
    ownedThreadRef.current = { key: currentDocKey, id: mintThreadId(), thread: null }
    setActiveThreadId(ownedThreadRef.current.id)
    setTurns([])
  }, [loading, persistOwnedThread, clearRunState, currentDocKey, mintThreadId])

  /** Show another stored line of the current document. */
  const switchThread = useCallback((id: string): void => {
    if (loading || id === '' || id === activeThreadId) return
    const target = docThreads.find((thread) => thread.id === id)
    if (target === undefined) return
    void (async () => {
      await persistOwnedThread()
      if (state.root === '' || state.selected === null) return
      ownedThreadRef.current = {
        key: `${state.root}\u0000${state.selected}`,
        id: target.id,
        thread: { ...target, root: state.root, selected: state.selected },
      }
      setActiveThreadId(target.id)
      setModelKey(target.modelKey)
      setTargetLang(target.targetLang)
      setReasoningEffort(target.reasoningEffort)
      setTurns(target.turns)
      clearRunState()
    })()
  }, [loading, activeThreadId, docThreads, persistOwnedThread, state.root, state.selected, clearRunState])

  /** Delete the line on screen; falls back to the newest remaining one. */
  const deleteActiveThread = useCallback((): void => {
    if (loading) return
    const owned = ownedThreadRef.current
    const currentRoot = state.root
    const currentSelected = state.selected
    const doomed: ChatThread | null = owned.thread
      ?? (owned.id !== '' && currentRoot !== '' && currentSelected !== null
        ? { id: owned.id, root: currentRoot, selected: currentSelected, modelKey, targetLang, turns: [] }
        : null)
    clearRunState()
    if (doomed !== null && currentRoot !== '' && currentSelected !== null) {
      void removeThreadEverywhere(apiRef.current!, currentRoot, doomed)
    } else {
      clearAiChatDraft()
    }
    const remaining = docThreads.filter((thread) => thread.id !== owned.id)
    setDocThreads(remaining)
    const next = remaining[0]
    if (next !== undefined && currentRoot !== '' && currentSelected !== null) {
      ownedThreadRef.current = {
        key: `${currentRoot}\u0000${currentSelected}`,
        id: next.id,
        thread: { ...next, root: currentRoot, selected: currentSelected },
      }
      setActiveThreadId(next.id)
      setTurns(next.turns)
      setModelKey(next.modelKey)
      setTargetLang(next.targetLang)
      setReasoningEffort(next.reasoningEffort)
      return
    }
    ownedThreadRef.current = { key: currentDocKey, id: mintThreadId(), thread: null }
    setActiveThreadId(ownedThreadRef.current.id)
    setTurns([])
  }, [loading, state.root, state.selected, modelKey, targetLang, turns, docThreads, clearRunState, currentDocKey, mintThreadId])

  /** Rename a stored line (the picker shows the name from then on). */
  const renameLine = useCallback((id: string, title: string): void => {
    const target = docThreads.find((thread) => thread.id === id)
    if (target === undefined) return
    const trimmed = title.trim()
    setDocThreads((previous) => previous.map((thread) => (
      thread.id === id ? { ...thread, title: trimmed === '' ? undefined : trimmed } : thread
    )))
    if (ownedThreadRef.current.id === id && ownedThreadRef.current.thread !== null) {
      ownedThreadRef.current.thread = {
        ...ownedThreadRef.current.thread,
        title: trimmed === '' ? undefined : trimmed,
      }
    }
    void renameThread(apiRef.current!, state.root, target, trimmed)
    setRenamingId(null)
  }, [docThreads, state.root])

  /**
   * Re-run this tab's last generation, verbatim.
   *
   * Read from the slot rather than from component memory: a slot outlives the
   * dialog (the host keeps the run), so the button is still there after closing
   * and reopening the panel — the missing 重新生成 the user reported in 提问.
   *
   * For an ask round the replayed history stops *before* the round being
   * regenerated, so the retry is "the same question again", not "the question
   * plus my earlier answer".
   */
  const regenerate = (): void => {
    if (loading || extracting) return
    setError(null)
    if (slot === null) {
      // No host run to repeat: this round is from before runs became jobs, or
      // its run never started (a rejected request). The thread still carries
      // what it takes, so repeat it in place rather than leaving the user with
      // nothing to click.
      const round = tab === 'ask' ? lastRoundOf(turns) : null
      if (round === null || state.root === '' || state.selected === null || modelKey === '') return
      const sep = modelKey.indexOf(MODE_KEY_SEP)
      void askRunner.run({
        cwd: state.root,
        pdf: state.selected,
        owner: { tab: 'ask', threadId: activeThreadId, answerTurnId: round.answerTurnId },
        request: {
          provider: modelKey.slice(0, sep),
          model: modelKey.slice(sep + 1),
          mode: round.mode,
          text: round.text,
          targetLang,
          question: round.question,
          reasoningEffort: effortFromChoice(selectedEffortValue(reasoning, supportedEffort)),
          history: historyBeforeTurn(turns, round.answerTurnId),
        },
      })
      return
    }
    if (slot.owner.tab === 'ask') {
      const round = slot.owner
      void askRunner.run({
        cwd: slot.cwd,
        pdf: slot.pdf,
        owner: round,
        request: { ...slot.request, history: historyBeforeTurn(turns, round.answerTurnId) },
      })
      return
    }
    if (slot.request.mode === 'summarize') {
      void askRunner.runSummarize({
        cwd: slot.cwd,
        pdf: slot.pdf,
        provider: slot.request.provider,
        model: slot.request.model,
        reasoningEffort: slot.request.reasoningEffort,
      })
      return
    }
    void askRunner.run({ cwd: slot.cwd, pdf: slot.pdf, owner: slot.owner, request: slot.request })
  }

  /**
   * Show 重新生成 whenever this tab has a run to repeat — running tabs hide it
   * (the Stop button takes that seat), and tabs that never ran have nothing to
   * repeat.
   *
   * The ask tab also counts a round that exists only in the thread: that is the
   * case for conversations from before runs became host jobs, which is exactly
   * where the button used to be missing.
   */
  const lastRunVisible = !loading && !extracting
    && (slot !== null || (tab === 'ask' && lastRoundOf(turns) !== null))

  const rangeFrom = parsePage(rangeFromText, Math.max(state.totalPages, 1))
  const rangeTo = parsePage(rangeToText, Math.max(state.totalPages, 1))

  /**
   * The passage the conversation was last asked about.
   *
   * A follow-up is a question about the same passage; the live in-page
   * selection is gone as soon as the panel is reopened (or the paper is), so
   * without this a 选段 follow-up had no source — the run button simply went
   * dark with nothing to explain why.
   */
  const previousSource = lastRoundText(turns)
  /** Where a selection-bound round would get its text from right now. */
  const sourceForSelection = quote !== '' ? 'selection' : previousSource !== '' ? 'previous' : 'none'

  const textReadyFor = (forScope: ReaderScope, forMode: AskMode): boolean => {
    // Full / page / range scopes always have a viable source (host-side text
    // extraction); only selection-bound modes need an in-page quote — or the
    // passage the previous round already carried.
    if (isSelectionLimited(forMode, forScope)) return sourceForSelection !== 'none'
    if (isMd) return state.selected !== null
    if (forScope === 'page') return state.pageText !== null || state.totalPages > 0
    if (forScope === 'range') return state.totalPages > 0 && rangeFrom >= 1 && rangeTo >= rangeFrom
    return state.totalPages > 0
  }

  const canRun = modelKey !== '' && !loading && (
    tab === 'summarize'
      ? isPdf && state.selected !== null
      : tab === 'template'
        ? textReadyFor(scope, 'template')
        : tab === 'ask'
          ? question.trim() === ''
            ? textReadyFor(scope, 'elaborate')
            : textReadyFor(scope, 'question') && question.trim() !== ''
          : textReadyFor('selection', 'translate')
  )

  const onQuestionKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return
    if (event.nativeEvent.isComposing) return
    if (canRun) void run()
  }

  if (!open) return null

  /** Preview of one source turn (full text stays for copy / history). */
  const renderTurnText = (turn: ChatTurnItem): string => {
    if (turn.kind !== 'scope') return turn.text
    if (turn.text.length <= SCOPE_PREVIEW_CHARS) return turn.text
    return `${turn.text.slice(0, SCOPE_PREVIEW_CHARS)}…`
  }

  const copyTurn = (turn: ChatTurnItem): void => { void copyToClipboard(turn.text, turn.id) }
  const copySource = (): void => {
    void copyToClipboard(turns.filter((turn) => turn.kind === 'scope').map((turn) => turn.text).join('\n\n'), 'source')
  }
  const copyQa = (): void => {
    const lines: string[] = []
    for (const turn of turns) {
      if (turn.kind === 'question') lines.push(`${t('ai.turn.question')}: ${turn.text}`)
      else if (turn.kind === 'answer') lines.push(`${t('ai.turn.answer')}: ${turn.text}`)
    }
    void copyToClipboard(lines.join('\n\n'), 'qa')
  }
  const copyAll = (): void => {
    const lines: string[] = []
    for (const turn of turns) {
      if (turn.kind === 'scope') lines.push(`${t('ai.turn.scope')}:\n${turn.text}`)
      else if (turn.kind === 'question') lines.push(`${t('ai.turn.question')}: ${turn.text}`)
      else if (turn.kind === 'answer') lines.push(`${t('ai.turn.answer')}: ${turn.text}`)
    }
    void copyToClipboard(lines.join('\n\n'), 'all')
  }

  const scopeHintAction = tab === 'template' ? t('ai.mode.template') : t('ai.mode.question')
  const scopeHint = scope === 'range'
    ? fill(t('ai.scopeHint.range'), { action: scopeHintAction })
    : scope === 'full'
      ? fill(t('ai.scopeHint.full'), { action: scopeHintAction })
      : scope === 'page'
        ? fill(t('ai.scopeHint.page'), { action: scopeHintAction })
        : t('ai.scopeHint.selection')

  return (
    <div
      className={mode === 'drawer' ? css.aiDock : css.aiOverlay}
      data-ai-overlay={mode === 'drawer' ? undefined : ''}
      data-ai-drawer={mode === 'drawer' ? (drawerOpen ? 'open' : 'collapsed') : undefined}
      style={mode === 'drawer' ? { width: drawerOpen ? drawerWidthFor(viewport) : railWidthFor(viewport) } : undefined}
      onMouseDown={(event) => { if (mode !== 'drawer' && event.target === event.currentTarget) onClose() }}
    >
      {mode === 'drawer' && (
        <div
          className={css.aiDockHead}
          onClick={() => { if (!drawerOpen) setDrawerOpenPersist(true) }}
          title={drawerOpen ? undefined : t('ai.collapseHint')}
        >
          <span className={css.aiDockLabel}>{t('ai.drawerTitle')}</span>
          <span className={css.aiDockActions}>
            {drawerOpen && (
              <button
                type="button"
                className={css.aiClose}
                title={t('ai.panelModeHint')}
                onClick={() => onModeChange?.(nextPanelMode(mode))}
              >
                {t(panelModeLabelKey(mode))}
              </button>
            )}
            <button type="button" className={css.aiClose} onClick={onClose} title={t('ai.close')}>{t('ai.close')}</button>
          </span>
        </div>
      )}
      <div
        className={`${css.aiDialog} ${mode === 'drawer' ? css.aiDialogDock : ''} ${mode === 'dialog' && dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${!composerOpen || (tab !== 'ask' && !outputToolsOpen && output !== '') ? css.aiDialogAuto : ''}`}
        ref={dialogSizing.dialogRef}
        style={mode === 'dialog' ? dialogSizing.dialogStyle : undefined}
      >
        {mode === 'dialog' && (
          <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
            <span className={css.aiTitle}>{t('ai.title')}</span>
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
        )}
        {mode === 'drawer' && drawerOpen && (
          <div className={css.aiDialogHeader}>
            <span className={css.aiTitle}>{t('ai.drawerTitle')}</span>
            <span className={css.aiHeaderActions}>
              <button
                type="button"
                className={css.aiClose}
                onClick={() => setDrawerOpenPersist(false)}
                title={t('ai.collapseHint')}
              >
                {t('ai.collapse')}
              </button>
            </span>
          </div>
        )}
        {mode === 'dialog' || drawerOpen
          ? models.length === 0
            ? <div className={css.notesEmpty}>{t('ai.noModels')}</div>
            : (
              <>
                <div className={css.aiBar}>
                  <button type="button" className={`${css.aiModeBtn} ${tab === 'translate' ? css.aiModeBtnActive : ''}`} onClick={() => setTab('translate')}>
                    {t('ai.mode.translate')}
                  </button>
                  <button type="button" className={`${css.aiModeBtn} ${tab === 'ask' ? css.aiModeBtnActive : ''}`} onClick={() => setTab('ask')}>
                    {t('ai.tab.ask')}
                  </button>
                  <button type="button" className={`${css.aiModeBtn} ${tab === 'template' ? css.aiModeBtnActive : ''}`} onClick={() => { setTab('template'); setScope('full') }}>
                    {t('ai.mode.template')}
                  </button>
                  {isPdf && (
                    <button type="button" className={`${css.aiModeBtn} ${tab === 'summarize' ? css.aiModeBtnActive : ''}`} onClick={() => setTab('summarize')}>
                      {t('ai.mode.summarize')}
                    </button>
                  )}
                  {tab === 'translate' && (
                    <select className={css.aiSelect} value={targetLang} onChange={(event) => setTargetLang(event.target.value as 'zh' | 'en')}>
                      <option value="zh">{t('ai.targetZh')}</option>
                      <option value="en">{t('ai.targetEn')}</option>
                    </select>
                  )}
                  {/* 两级联动：先 provider，模型列表取决于它。状态都从 modelKey 派生。 */}
                  <select
                    className={css.aiSelect}
                    value={modelCoupling.provider}
                    onChange={(event) => {
                      const next = coupledModelSelect(models, `${event.target.value}${MODEL_KEY_SEP}`)
                      setModelKey(next.effectiveKey)
                    }}
                  >
                    {modelCouplingGroups.map(([provider, groupModels]) => (
                      <option key={provider} value={provider}>{providerLabel(provider, groupModels)}</option>
                    ))}
                  </select>
                  <select
                    className={css.aiSelect}
                    value={modelKey}
                    onChange={(event) => setModelKey(event.target.value)}
                  >
                    {modelCoupling.models.map((model) => (
                      <option key={modelKeyOf(model)} value={modelKeyOf(model)}>{modelLabel(model)}</option>
                    ))}
                  </select>
                  {effortSupported && (
                    <>
                      <span className={css.aiScopeLabel}>{t('ai.effort')}</span>
                      <select
                        className={css.aiSelect}
                        title={t('ai.effort.hint')}
                        value={selectedEffortValue(reasoning, supportedEffort)}
                        onChange={(event) => setReasoningEffort(effortFromChoice(event.target.value))}
                      >
                        {effortOptions.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                    </>
                  )}
                </div>

                {(tab === 'ask' || tab === 'template') && (
                  <div className={css.aiBar}>
                    <span className={css.aiScopeLabel}>{t('ai.scope.label')}</span>
                    <select className={css.aiSelect} value={scope} onChange={(event) => setScope(event.target.value as ReaderScope)}>
                      {SCOPE_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>{t(option.labelKey)}</option>
                      ))}
                    </select>
                    {scope === 'range' && (
                      <>
                        <span className={css.aiScopeLabel}>{t('ai.rangeFrom')}</span>
                        <input className={css.aiPageInput} type="text" inputMode="numeric" value={rangeFromText} onChange={(event) => setRangeFromText(event.target.value)} />
                        <span className={css.aiScopeLabel}>{t('ai.rangeTo')}</span>
                        <input className={css.aiPageInput} type="text" inputMode="numeric" value={rangeToText} onChange={(event) => setRangeToText(event.target.value)} />
                        <span className={css.aiScopeHint}>{fill(t('ai.rangeBound'), { max: Math.max(state.totalPages, 1) })}</span>
                      </>
                    )}
                    <div className={css.aiScopeHint}>{scopeHint}</div>
                  </div>
                )}

                {tab === 'summarize' && <div className={css.notesEmpty}>{t('ai.summarizeHint')}</div>}

                {tab === 'template' && (
                  <>
                    <div className={css.aiModeBar}>
                      <button
                        type="button"
                        className={`${css.aiModeBtn} ${templateSet === 'paper' ? css.aiModeBtnActive : ''}`}
                        onClick={() => setTemplateSet('paper')}
                      >
                        {t('ai.tplSetPaper')}
                      </button>
                      <button
                        type="button"
                        className={`${css.aiModeBtn} ${templateSet === 'survey' ? css.aiModeBtnActive : ''}`}
                        onClick={() => setTemplateSet('survey')}
                      >
                        {t('ai.tplSetSurvey')}
                      </button>
                    </div>
                    <div className={css.aiTemplateGrid}>
                      {(templateSet === 'survey' ? SURVEY_TEMPLATES : PAPER_TEMPLATES).map((item) => (
                        <button
                          key={item.key}
                          type="button"
                          className={`${css.aiTemplateBtn} ${templateKey === item.key ? css.aiTemplateBtnActive : ''}`}
                          onClick={() => setTemplateKey(item.key)}
                        >
                          {t(item.labelKey)}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {tab === 'ask' && (
                  <>
                    {docThreads.length > 0 && (
                      <div className={css.aiSessionBar}>
                        <span className={css.aiScopeLabel}>{t('ai.session')}</span>
                        {renamingId === activeThreadId ? (
                          <input
                            className={css.aiSessionRename}
                            autoFocus
                            value={renameText}
                            onChange={(event) => setRenameText(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') renameLine(activeThreadId, renameText)
                              else if (event.key === 'Escape') setRenamingId(null)
                            }}
                            onBlur={() => renameLine(activeThreadId, renameText)}
                            placeholder={t('ai.sessionNameHint')}
                          />
                        ) : (
                          <select
                            className={css.aiSelect}
                            title={t('ai.sessionHint')}
                            value={activeThreadId}
                            disabled={loading}
                            onChange={(event) => switchThread(event.target.value)}
                          >
                            {/* A brand-new line has no stored record yet, so it
                                needs its own row or the select would show the
                                wrong (stored) conversation. */}
                            {!docThreads.some((thread) => thread.id === activeThreadId) && (
                              <option value={activeThreadId}>{t('ai.sessionNew')}</option>
                            )}
                            {docThreads.map((thread) => (
                              <option key={thread.id} value={thread.id}>
                                {fill(t('ai.sessionRow'), { title: threadTitle(thread, 42), rounds: countRounds(thread) })}
                              </option>
                            ))}
                          </select>
                        )}
                        <span className={css.aiSessionCount}>{fill(t('ai.sessionCount'), { n: docThreads.length })}</span>
                        <button
                          type="button"
                          className={css.aiCopyBtn}
                          disabled={loading || activeThreadId === ''}
                          onClick={() => { setRenamingId(activeThreadId); setRenameText(threadTitle(docThreads.find((thread) => thread.id === activeThreadId) ?? { id: '', root: '', selected: '', modelKey: '', targetLang: 'zh', turns: [] })) }}
                        >
                          {t('ai.sessionRename')}
                        </button>
                        <button type="button" className={css.aiCopyBtn} disabled={loading} onClick={deleteActiveThread}>
                          {t('ai.sessionDelete')}
                        </button>
                      </div>
                    )}
                    <div
                      ref={chatRef}
                      onScroll={onChatScroll}
                      className={`${css.aiChat} ${!composerOpen ? css.aiChatFill : ''}`}
                    >
                      {restoredNote !== null && turns.length > 0 && (
                        <div className={css.aiRestored}>
                          {fill(t('ai.restored'), { rounds: restoredNote })}
                          <button type="button" className={css.aiRestoredDismiss} onClick={() => setRestoredNote(null)}>
                            {t('ai.restoredDismiss')}
                          </button>
                        </div>
                      )}
                      {turns.length === 0
                        ? (quote !== ''
                          ? <div className={css.aiQuote}>{quote}</div>
                          : <div className={css.aiChatEmpty}>{t('ai.chatEmpty')}</div>)
                        : turns.map((turn) => (
                          <div key={turn.id} className={`${css.aiTurn} ${streamingId === turn.id ? css.aiTurnStreaming : ''}`}>
                            <div className={css.aiTurnHead}>
                              <span className={css.aiTurnTag}>{t(TURN_TAG[turn.kind])}</span>
                              <button type="button" className={css.aiTurnCopy} onClick={() => copyTurn(turn)}>
                                {copiedKey === turn.id ? t('ai.copied') : t('ai.copy')}
                              </button>
                            </div>
                            <div className={css.aiTurnText}>
                              {turn.kind === 'answer'
                                ? (
                                  <>
                                    {turn.text === '' && streamingId === turn.id && (
                                      <span className={css.aiTurnWaiting}>
                                        {thinking !== ''
                                          ? fill(t('ai.thinking'), { n: thinking.length, sec: waited })
                                          : fill(t('ai.waitingOutput'), { sec: waited })}
                                      </span>
                                    )}
                                    {thinking !== '' && slot?.owner.tab === 'ask' && slot.owner.answerTurnId === turn.id && (
                                      <details className={css.aiThinkingBox}>
                                        <summary className={css.aiThinkingToggle}>{t('ai.thinkingShow')}</summary>
                                        <div className={css.aiThinkingText}>{thinking}</div>
                                      </details>
                                    )}
                                    {turn.text === '' && streamingId === turn.id && note !== null && (
                                      <span className={css.aiTurnNote}>
                                        {note.kind === 'empty'
                                          ? fill(t('ai.noteEmpty'), { attempt: note.attempt, total: note.total })
                                          : fill(t('ai.noteRetry'), { attempt: note.attempt, total: note.total })}
                                      </span>
                                    )}
                                    <MarkdownRenderer markdown={turn.text} className={css.aiTurnMd} />
                                  </>
                                )
                                : renderTurnText(turn)}
                            </div>
                          </div>
                        ))}
                    </div>
                    {composerOpen ? (
                      <>
                        {turns.length > 0 && (
                          <div className={css.aiToolRow}>
                            <button type="button" className={css.aiCopyBtn} onClick={copySource}>
                              {copiedKey === 'source' ? t('ai.copied') : t('ai.copySource')}
                            </button>
                            <button type="button" className={css.aiCopyBtn} onClick={copyQa}>
                              {copiedKey === 'qa' ? t('ai.copied') : t('ai.copyConversation')}
                            </button>
                            <button type="button" className={css.aiCopyBtn} onClick={copyAll}>
                              {copiedKey === 'all' ? t('ai.copied') : t('ai.copyAll')}
                            </button>
                            <button type="button" className={css.aiCopyBtn} disabled={loading} onClick={startNewThread}>
                              {t('ai.sessionNewBtn')}
                            </button>
                            <button type="button" className={css.aiCopyBtn} disabled={loading || turns.length === 0} onClick={deleteActiveThread}>
                              {t('ai.sessionDelete')}
                            </button>
                          </div>
                        )}
                        {turns.length > 0 && !historyStored && (
                          <div className={css.aiStoreWarn}>{t('ai.storeFailed')}</div>
                        )}
                        {tab === 'ask' && isSelectionLimited(question.trim() === '' ? 'elaborate' : 'question', scope) && (
                          <div className={css.aiMdHint}>
                            {sourceForSelection === 'previous'
                              // Say it out loud: a follow-up quietly reusing the
                              // previous passage would otherwise look like the
                              // selection picker being ignored.
                              ? t('ai.usingPreviousSource')
                              : sourceForSelection === 'none'
                                ? t('ai.needSelectionHint')
                                : ''}
                          </div>
                        )}
                        <div className={css.aiComposerBox}>
                          <input
                            className={css.aiQuestion}
                            value={question}
                            onChange={(event) => setQuestion(event.target.value)}
                            onKeyDown={onQuestionKeyDown}
                            placeholder={t('ai.askHint')}
                          />
                          <button type="button" className={css.aiCollapseBtn} onClick={toggleComposer} title={t('ai.collapseComposer')}>
                            {t('ai.collapse')}
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className={css.aiComposerBar}>
                        <button type="button" className={css.aiComposerBtn} onClick={toggleComposer}>
                          {t('ai.expandComposer')}
                        </button>
                        {turns.length > 0 && (
                          <button type="button" className={css.aiCopyBtn} onClick={copyAll}>
                            {copiedKey === 'all' ? t('ai.copied') : t('ai.copyAll')}
                          </button>
                        )}
                        <button type="button" className={css.aiCopyBtn} disabled={loading} onClick={startNewThread}>
                          {t('ai.sessionNewBtn')}
                        </button>
                      </div>
                    )}
                  </>
                )}

                {tab !== 'ask' && (
                  <div className={`${css.aiOutput} ${(!outputToolsOpen || dialogSizing.fullscreen) && output !== '' ? css.aiOutputFill : ''}`}>
                    {output !== ''
                      ? <MarkdownRenderer markdown={output} className={css.aiOutputMd} />
                      : (
                        <span className={css.aiOutputPlaceholder}>
                          {loading
                            ? (thinking !== ''
                              ? fill(t('ai.thinking'), { n: thinking.length, sec: waited })
                              : fill(t('ai.waitingOutput'), { sec: waited }))
                            : extracting ? t('ai.extracting') : t('ai.outputPlaceholder')}
                          {loading && note !== null && (
                            <span className={css.aiTurnNote}>
                              {note.kind === 'empty'
                                ? fill(t('ai.noteEmpty'), { attempt: note.attempt, total: note.total })
                                : fill(t('ai.noteRetry'), { attempt: note.attempt, total: note.total })}
                            </span>
                          )}
                        </span>
                      )}
                  </div>
                )}
                {tab !== 'ask' && thinking !== '' && (
                  <details className={css.aiThinkingBox}>
                    <summary className={css.aiThinkingToggle}>{t('ai.thinkingShow')}</summary>
                    <div className={css.aiThinkingText}>{thinking}</div>
                  </details>
                )}
                {tab !== 'ask' && output !== '' && !outputToolsOpen && (
                  <div className={css.aiComposerBar}>
                    <button type="button" className={css.aiComposerBtn} onClick={toggleOutputTools}>
                      {t('ai.expandTools')}
                    </button>
                  </div>
                )}
                {tab !== 'ask' && output !== '' && outputToolsOpen && (
                  <div className={css.aiToolsBox}>
                    <div className={css.aiMdHint}>{t('ai.mdHint')}</div>
                    <button type="button" className={css.aiCopyBtn} onClick={toggleOutputTools}>{t('ai.collapse')}</button>
                  </div>
                )}
                {shownError !== null && <div className={css.aiError}>{shownError}</div>}
                <div className={css.aiActions}>
                  {tab !== 'ask' && output !== '' && !loading && !extracting && (
                    <button type="button" className={css.aiCopyBtn} onClick={() => void copyToClipboard(output, 'single')}>
                      {copiedKey === 'single' ? t('ai.copied') : t('ai.copy')}
                    </button>
                  )}
                  {loading && (
                    <button type="button" className={css.aiStopBtn} onClick={stop}>{t('ai.stop')}</button>
                  )}
                  {lastRunVisible && (
                    <button type="button" className={css.aiRegenerateBtn} onClick={regenerate} title={t('ai.regenerateTitle')}>
                      {t('ai.regenerate')}
                    </button>
                  )}
                  <button type="button" className={css.aiRunBtn} disabled={!canRun} onClick={() => void run()}>
                    {loading ? t('ai.running') : extracting ? t('ai.extracting') : t('ai.run')}
                  </button>
                  {stopped && <span className={css.aiStopped}>{t('ai.stopped')}</span>}
                </div>
              </>
            )
          : null}
        {mode === 'dialog' && <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />}
      </div>
    </div>
  )
}
