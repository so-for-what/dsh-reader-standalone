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
import { type RecommendSession, type RecommendSessionsState } from './recommend-sessions.ts';
/** Where the parked search sessions live (per browser). */
export declare const SESSIONS_KEY = "dsh.reader.recommendSessions";
/** Writing the whole store on every keystroke is wasteful; coalesce bursts. */
export declare const SESSIONS_SAVE_DEBOUNCE_MS = 400;
/**
 * Load the parked sessions, falling back to (and migrating) the legacy
 * single-config blob so an existing user keeps their last search.
 */
export declare function loadStoredSessions(): RecommendSessionsState;
/** Best-effort write (a quota / private-mode failure must never break a run). */
export declare function writeStoredSessions(state: RecommendSessionsState): void;
/** A change to apply to one parked session (value, or a function of its latest state). */
export type StoredSessionPatch = Partial<RecommendSession> | ((current: RecommendSession) => Partial<RecommendSession>);
/**
 * Patch one parked session directly in `localStorage`.
 *
 * This is the runner's fallback path: with the panel unmounted there is no React
 * state to patch, but the run is still streaming results, and dropping them
 * would recreate the very bug this whole feature exists to fix.
 */
export declare function patchStoredSession(id: string, patch: StoredSessionPatch): void;
//# sourceMappingURL=recommend-store.d.ts.map