/**
 * recommend-sessions: pure session-store logic for the “find papers” panel.
 *
 * The recommender used to be a single scratch pad: starting a second search
 * wiped the first one's query, config and results, and a search that stalled
 * (the school gateway's empty responses) left the user with nothing to go back
 * to. This module models **several search sessions parked side by side**: each
 * one owns its query, English phrases, config, model + thinking intensity, its
 * last result, and whether its last attempt was stopped/failed. The panel keeps
 * the whole array in `localStorage` and renders one session at a time.
 *
 * Everything here is pure (no React, no DOM, no i18n) so the store's rules —
 * capacity, migration of the legacy single-config blob, and the "removing the
 * active session must leave a usable one" invariant — are unit-testable
 * without a browser.
 * @module dsh-reader/client/recommend-sessions
 */

import type { RecommenderCandidate, RecommendPickResult } from '../core/types.ts'

/** The persisted slice of one search's configuration (mirrors the panel). */
export interface RecommendConfigDraft {
  sources: string[]
  categories: string[]
  timeWindowDays: number
  showCount: number
  autoTranslate: boolean
  /** Recency vs established-work bias. */
  bias: 'recent' | 'balanced' | 'classic'
  /** Terms the user explicitly does not want (comma/line separated, raw text). */
  exclude: string
  /**
   * How many candidates the first pass pulls in — the funnel's mouth. The pool
   * itself spends no model quota (one arXiv call, ~6s for 1000), so this is the
   * cheapest lever on recall.
   */
  poolSize: number
  /** Mark each paper as “to read” the moment its download lands. */
  afterBacklog: boolean
  /** Move each landed paper out of tmp/ into its own folder under 正式/. */
  afterPromote: boolean
}

/** arXiv categories offered in the config. */
export const ARXIV_CATEGORIES = ['cs.RO', 'cs.AI', 'cs.CV', 'cs.LG', 'eess.SY', 'math.OC'] as const

/** First-pass pool sizes offered in the config (host clamps to 100..2000). */
export const POOL_SIZES = [200, 500, 1000, 2000] as const

/** Time windows offered in the config (0 = any time). */
export const TIME_WINDOW_DAYS = [7, 30, 90, 365, 0] as const

/** How many candidates a run shows, offered in the config. */
export const SHOW_COUNTS = [5, 8, 12, 16, 20, 30] as const

/**
 * Snap a stored number onto the option the UI actually offers.
 *
 * A `<select value={stored}>` whose value is not among its `<option>`s renders
 * the FIRST option while the run still uses the stored number — the panel then
 * says “7 天” and searches 14. Legacy blobs (and hand-edited localStorage) can
 * hold any value the validator allowed, so the value is snapped here, once, at
 * the boundary where untrusted records are read.
 */
function snapToOption(value: unknown, options: readonly number[], fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  if (options.includes(value)) return value
  return options.reduce((best, option) => (Math.abs(option - value) < Math.abs(best - value) ? option : best), options[0]!)
}

/** Default first-pass pool: one arXiv call, ~6s, no model spend. */
export const DEFAULT_POOL_SIZE = 1000

/** How many sessions stay parked; the least recently touched one is evicted. */
export const MAX_SESSIONS = 8

/** How long a derived session title may be (before the locale placeholder). */
export const SESSION_TITLE_LIMIT = 26

/** Default search configuration for a brand-new session. */
export function defaultConfig(): RecommendConfigDraft {
  return {
    sources: ['arxiv', 'hf-daily'],
    categories: ['cs.RO', 'cs.AI', 'cs.CV'],
    timeWindowDays: 90,
    showCount: 12,
    autoTranslate: true,
    bias: 'balanced',
    exclude: '',
    poolSize: DEFAULT_POOL_SIZE,
    afterBacklog: false,
    afterPromote: false,
  }
}

/**
 * What happened to a session's most recent attempt. `'running'` is live-only —
 * a reload never restores a phantom in-flight search (see `parseSessions`).
 */
export type RecommendPhase = 'idle' | 'running' | 'done' | 'stopped' | 'error'

/** One completed (fetch + rank) round as the session remembers it. */
export interface RecommendSessionResult {
  candidates: RecommenderCandidate[]
  /** The English phrases actually searched. */
  phrases: string[]
  scanned: number
  dropped: number
  failed: string[]
  /** Candidates a dead model batch left unparsed (dropped, shown as a warning). */
  unscored?: number
  rounds: number
  /** Candidates the first pass pulled in (the funnel's mouth). */
  pooled?: number
  /** How many of those the title screen kept for the abstract pass. */
  titlePicked?: number
}

/** One parked search: everything needed to resume it exactly where it stopped. */
export interface RecommendSession {
  id: string
  /** User-given name; '' means “derive the label from the query”. */
  name: string
  createdAt: number
  updatedAt: number
  query: string
  phrasesText: string
  cfg: RecommendConfigDraft
  /** Serialized `provider\0model` key ('' while the model list is loading). */
  modelKey: string
  /** Opaque thinking-intensity id ('' = follow the provider default). */
  effort: string
  /** Last successful round, or null when none ever finished. */
  result: RecommendSessionResult | null
  phase: RecommendPhase
  /** Last error text (search or download), or null. */
  error: string | null
  /**
   * Titles of papers the user already read, used as search seeds. Session-level
   * (not part of `cfg`): it is a per-search targeting choice, like the query.
   */
  seedTitles: string[]
  /** Checked candidate ids (kept per session so switching never clears them). */
  selected: string[]
  /**
   * Candidate ids the user marked “不对口” — hidden from the batch and remembered
   * for this session, so a re-run does not put the same paper back in front of
   * them. Reversible (the panel offers “恢复已忽略”).
   */
  dismissed: string[]
  /** Per-candidate download outcomes, keyed by candidate id. */
  statuses: Record<string, RecommendPickResult>
}

/** The whole persisted store: every parked session plus the active one. */
export interface RecommendSessionsState {
  sessions: RecommendSession[]
  activeId: string
}

/** A fresh, collision-resistant session id (no crypto dependency needed). */
export function newSessionId(now: number, rand: () => number = Math.random): string {
  return `rs${now.toString(36)}${Math.floor(rand() * 0x1000000).toString(36)}`
}

/** Build one empty session (optionally seeded by a query / config). */
export function createSession(
  now: number,
  init: Partial<Pick<RecommendSession, 'query' | 'phrasesText' | 'cfg' | 'modelKey' | 'effort' | 'name'>> = {},
  rand: () => number = Math.random,
): RecommendSession {
  return {
    id: newSessionId(now, rand),
    name: init.name ?? '',
    createdAt: now,
    updatedAt: now,
    query: init.query ?? '',
    phrasesText: init.phrasesText ?? '',
    cfg: init.cfg ?? defaultConfig(),
    modelKey: init.modelKey ?? '',
    effort: init.effort ?? '',
    result: null,
    phase: 'idle',
    error: null,
    seedTitles: [],
    selected: [],
    dismissed: [],
    statuses: {},
  }
}

/** A store holding exactly one empty session. */
export function emptyState(now: number, rand: () => number = Math.random): RecommendSessionsState {
  const session = createSession(now, {}, rand)
  return { sessions: [session], activeId: session.id }
}

/** The active session (null only for a malformed/empty store). */
export function activeSession(state: RecommendSessionsState): RecommendSession | null {
  return state.sessions.find((session) => session.id === state.activeId) ?? state.sessions[0] ?? null
}

/**
 * The label shown for one session: the user's name, else the first line of the
 * query (truncated), else '' so the caller can substitute a localized
 * placeholder.
 */
export function sessionTitle(session: RecommendSession, limit = SESSION_TITLE_LIMIT): string {
  const named = session.name.trim()
  if (named !== '') return named
  const firstLine = session.query.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? ''
  if (firstLine === '') return ''
  return firstLine.length > limit ? `${firstLine.slice(0, limit)}…` : firstLine
}

/** Coerce an untrusted config blob into a valid draft (never throws). */
export function normalizeConfig(raw: unknown): RecommendConfigDraft {
  const base = defaultConfig()
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const strings = (value: unknown, fallback: string[]): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : fallback
  return {
    sources: (() => {
      const list = strings(record.sources, base.sources)
      return list.length > 0 ? list : base.sources
    })(),
    categories: strings(record.categories, base.categories),
    // Range-validate first (out-of-range junk falls back to the default), then
    // snap a VALID legacy value onto the nearest offered option — see `snapToOption`.
    timeWindowDays: typeof record.timeWindowDays === 'number' && record.timeWindowDays >= 0
      ? snapToOption(record.timeWindowDays, TIME_WINDOW_DAYS, base.timeWindowDays)
      : base.timeWindowDays,
    showCount: typeof record.showCount === 'number' && record.showCount >= 1 && record.showCount <= 30
      ? snapToOption(record.showCount, SHOW_COUNTS, base.showCount)
      : base.showCount,
    autoTranslate: record.autoTranslate === false ? false : base.autoTranslate,
    bias: record.bias === 'recent' || record.bias === 'classic' ? record.bias : base.bias,
    exclude: typeof record.exclude === 'string' ? record.exclude : base.exclude,
    poolSize: typeof record.poolSize === 'number' && record.poolSize >= 100 && record.poolSize <= 2000
      ? snapToOption(record.poolSize, POOL_SIZES, base.poolSize)
      : base.poolSize,
    afterBacklog: record.afterBacklog === true,
    afterPromote: record.afterPromote === true,
  }
}

/** Coerce one untrusted session record; null when it has no usable id. */
function normalizeSession(raw: unknown): RecommendSession | null {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '') return null
  const now = typeof record.updatedAt === 'number' ? record.updatedAt : Date.now()
  const phaseRaw = record.phase
  // A stored 'running' means the tab was closed mid-search: it is an
  // interrupted attempt, not something to keep spinning in the UI.
  const phase: RecommendPhase = phaseRaw === 'done' || phaseRaw === 'error' || phaseRaw === 'idle'
    ? phaseRaw
    : phaseRaw === 'running' || phaseRaw === 'stopped'
      ? 'stopped'
      : 'idle'
  const resultRaw = (typeof record.result === 'object' && record.result !== null ? record.result : {}) as Record<string, unknown>
  const candidateList = Array.isArray(resultRaw.candidates) ? resultRaw.candidates : null
  const result: RecommendSessionResult | null = candidateList === null
    ? null
    : {
        candidates: candidateList.filter((item): item is RecommenderCandidate =>
          typeof item === 'object' && item !== null && typeof (item as RecommenderCandidate).id === 'string'),
        phrases: Array.isArray(resultRaw.phrases) ? resultRaw.phrases.filter((p): p is string => typeof p === 'string') : [],
        scanned: typeof resultRaw.scanned === 'number' ? resultRaw.scanned : 0,
        dropped: typeof resultRaw.dropped === 'number' ? resultRaw.dropped : 0,
        failed: Array.isArray(resultRaw.failed) ? resultRaw.failed.filter((f): f is string => typeof f === 'string') : [],
        ...(typeof resultRaw.unscored === 'number' && resultRaw.unscored > 0 ? { unscored: resultRaw.unscored } : {}),
        rounds: typeof resultRaw.rounds === 'number' ? resultRaw.rounds : 1,
      }
  const statuses: Record<string, RecommendPickResult> = {}
  if (typeof record.statuses === 'object' && record.statuses !== null) {
    for (const [key, value] of Object.entries(record.statuses as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue
      const pick = value as Record<string, unknown>
      statuses[key] = {
        id: typeof pick.id === 'string' ? pick.id : key,
        downloadedPath: typeof pick.downloadedPath === 'string' ? pick.downloadedPath : null,
        skippedReason: typeof pick.skippedReason === 'string' ? pick.skippedReason : null,
      }
    }
  }
  return {
    id: record.id,
    name: typeof record.name === 'string' ? record.name : '',
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : now,
    updatedAt: now,
    query: typeof record.query === 'string' ? record.query : '',
    phrasesText: typeof record.phrasesText === 'string' ? record.phrasesText : '',
    cfg: normalizeConfig(record.cfg),
    modelKey: typeof record.modelKey === 'string' ? record.modelKey : '',
    effort: typeof record.effort === 'string' ? record.effort : '',
    result,
    phase,
    error: typeof record.error === 'string' ? record.error : null,
    seedTitles: Array.isArray(record.seedTitles)
      ? record.seedTitles.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
      : [],
    selected: Array.isArray(record.selected) ? record.selected.filter((s): s is string => typeof s === 'string') : [],
    dismissed: Array.isArray(record.dismissed) ? record.dismissed.filter((s): s is string => typeof s === 'string') : [],
    statuses,
  }
}

/** Drop the least recently touched non-active sessions past the cap. */
function capSessions(sessions: RecommendSession[], activeId: string): RecommendSession[] {
  if (sessions.length <= MAX_SESSIONS) return sessions
  const victims = sessions
    .filter((session) => session.id !== activeId)
    .sort((a, b) => a.updatedAt - b.updatedAt)
  const doomed = new Set(victims.slice(0, sessions.length - MAX_SESSIONS).map((session) => session.id))
  return sessions.filter((session) => !doomed.has(session.id))
}

/**
 * Parse the persisted store. Returns null when there is nothing usable so the
 * caller can seed a fresh store (or migrate the legacy single-config blob).
 */
export function parseSessions(raw: string | null): RecommendSessionsState | null {
  if (raw === null || raw === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return null
  }
  const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
  if (!Array.isArray(record.sessions)) return null
  const sessions = record.sessions
    .map(normalizeSession)
    .filter((session): session is RecommendSession => session !== null)
  if (sessions.length === 0) return null
  const activeId = typeof record.activeId === 'string' && sessions.some((session) => session.id === record.activeId)
    ? record.activeId
    : sessions[0]!.id
  return { sessions: capSessions(sessions, activeId), activeId }
}

/** Serialize the store for localStorage. */
export function serializeSessions(state: RecommendSessionsState): string {
  return JSON.stringify({ sessions: state.sessions, activeId: state.activeId })
}

/**
 * Insert or replace one session in place (new sessions go to the front), then
 * enforce the capacity cap. Array order — not `updatedAt` — drives the list so
 * the rows never jump around while the user types in the active one.
 */
export function upsertSession(state: RecommendSessionsState, session: RecommendSession): RecommendSessionsState {
  const index = state.sessions.findIndex((item) => item.id === session.id)
  const sessions = index >= 0
    ? state.sessions.map((item) => (item.id === session.id ? session : item))
    : [session, ...state.sessions]
  return {
    sessions: capSessions(sessions, state.activeId),
    activeId: state.activeId === '' ? session.id : state.activeId,
  }
}

/** Merge a partial patch into one session (no-op when the id is unknown). */
export function patchSession(
  state: RecommendSessionsState,
  id: string,
  patch: Partial<RecommendSession>,
): RecommendSessionsState {
  const current = state.sessions.find((session) => session.id === id)
  if (current === undefined) return state
  return upsertSession(state, { ...current, ...patch, id: current.id })
}

/** Rename one session (blank falls back to the derived query title). */
export function renameSession(state: RecommendSessionsState, id: string, name: string): RecommendSessionsState {
  return patchSession(state, id, { name: name.trim() })
}

/**
 * Remove one session. Removing the active one activates the next most recently
 * touched; removing the last one leaves a fresh empty session behind so the
 * panel always has something to render.
 */
export function removeSession(
  state: RecommendSessionsState,
  id: string,
  now: number,
  rand: () => number = Math.random,
): RecommendSessionsState {
  const sessions = state.sessions.filter((session) => session.id !== id)
  if (sessions.length === 0) return emptyState(now, rand)
  if (state.activeId !== id) return { sessions, activeId: state.activeId }
  const next = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0]!
  return { sessions, activeId: next.id }
}

/** Switch the active session (unknown ids are ignored). */
export function setActiveSession(state: RecommendSessionsState, id: string): RecommendSessionsState {
  if (!state.sessions.some((session) => session.id === id)) return state
  return { sessions: state.sessions, activeId: id }
}

/**
 * Hide one candidate from a session's batch and remember it, so a re-run does
 * not put the same paper back in front of the user.
 *
 * The candidate is also unchecked: leaving it selected would silently keep it in
 * “下载所选”, which is the opposite of what “不对口” means.
 */
export function dismissCandidate(
  state: RecommendSessionsState,
  id: string,
  candidateId: string,
): RecommendSessionsState {
  const session = state.sessions.find((item) => item.id === id)
  if (session === undefined || session.dismissed.includes(candidateId)) return state
  return patchSession(state, id, {
    dismissed: [...session.dismissed, candidateId],
    selected: session.selected.filter((selectedId) => selectedId !== candidateId),
  })
}

/** Forget every dismissal of one session (the “恢复已忽略” action). */
export function restoreDismissed(state: RecommendSessionsState, id: string): RecommendSessionsState {
  const session = state.sessions.find((item) => item.id === id)
  if (session === undefined || session.dismissed.length === 0) return state
  return patchSession(state, id, { dismissed: [] })
}
