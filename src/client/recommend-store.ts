/**
 * recommend-store: the one place that touches the parked-session blob in
 * `localStorage`.
 *
 * Two very different callers need the same store: the panel (React state, which
 * re-renders) and the background runner (no DOM node at all — it must keep
 * filing results into the store while the panel is closed). Keeping the
 * read/write rules here means the two can never disagree about the key, the
 * legacy migration, or the shape they write.
 * @module dsh-reader/client/recommend-store
 */

import {
  createSession,
  normalizeConfig,
  parseSessions,
  patchSession,
  serializeSessions,
  type RecommendSession,
  type RecommendSessionsState,
} from './recommend-sessions.ts'

/** Where the parked search sessions live (per browser). */
export const SESSIONS_KEY = 'dsh.reader.recommendSessions'
/** Pre-session-store keys, migrated into the first session on load. */
const LEGACY_CFG_KEY = 'dsh.reader.recommendConfig'
const LEGACY_MODEL_KEY = 'dsh.reader.recommendModel'
const LEGACY_EFFORT_KEY = 'dsh.reader.recommendEffort'
/** Writing the whole store on every keystroke is wasteful; coalesce bursts. */
export const SESSIONS_SAVE_DEBOUNCE_MS = 400

/**
 * Load the parked sessions, falling back to (and migrating) the legacy
 * single-config blob so an existing user keeps their last search.
 */
export function loadStoredSessions(): RecommendSessionsState {
  let raw: string | null = null
  try { raw = window.localStorage.getItem(SESSIONS_KEY) } catch { raw = null }
  const parsed = parseSessions(raw)
  if (parsed !== null) return parsed
  const now = Date.now()
  let cfg = normalizeConfig(undefined)
  let modelKey = ''
  let effort = ''
  // Each read is isolated: a corrupt `recommendConfig` blob must not cost the
  // user their stored model/thinking preference as well (they shared one try,
  // so a JSON.parse throw skipped the two reads after it).
  try {
    const legacyCfg = window.localStorage.getItem(LEGACY_CFG_KEY)
    if (legacyCfg !== null) cfg = normalizeConfig(JSON.parse(legacyCfg) as unknown)
  } catch { /* keep defaults */ }
  try { modelKey = window.localStorage.getItem(LEGACY_MODEL_KEY) ?? '' } catch { /* keep defaults */ }
  try { effort = window.localStorage.getItem(LEGACY_EFFORT_KEY) ?? '' } catch { /* keep defaults */ }
  const session = createSession(now, { cfg, modelKey, effort })
  return { sessions: [session], activeId: session.id }
}

/** Best-effort write (a quota / private-mode failure must never break a run). */
export function writeStoredSessions(state: RecommendSessionsState): void {
  try { window.localStorage.setItem(SESSIONS_KEY, serializeSessions(state)) } catch { /* quota / private mode */ }
}

/** A change to apply to one parked session (value, or a function of its latest state). */
export type StoredSessionPatch =
  | Partial<RecommendSession>
  | ((current: RecommendSession) => Partial<RecommendSession>)

/**
 * Patch one parked session directly in `localStorage`.
 *
 * This is the runner's fallback path: with the panel unmounted there is no React
 * state to patch, but the run is still streaming results, and dropping them
 * would recreate the very bug this whole feature exists to fix.
 */
export function patchStoredSession(id: string, patch: StoredSessionPatch): void {
  let raw: string | null = null
  try { raw = window.localStorage.getItem(SESSIONS_KEY) } catch { return }
  const state = parseSessions(raw)
  if (state === null) return
  const current = state.sessions.find((session) => session.id === id)
  if (current === undefined) return
  const changes = typeof patch === 'function' ? patch(current) : patch
  writeStoredSessions(patchSession(state, id, { ...changes, updatedAt: Date.now() }))
}
