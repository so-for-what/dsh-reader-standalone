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
import type { RecommenderCandidate, RecommendPickResult } from '../core/types.ts';
/** The persisted slice of one search's configuration (mirrors the panel). */
export interface RecommendConfigDraft {
    sources: string[];
    categories: string[];
    timeWindowDays: number;
    showCount: number;
    autoTranslate: boolean;
    /** Recency vs established-work bias. */
    bias: 'recent' | 'balanced' | 'classic';
    /** Terms the user explicitly does not want (comma/line separated, raw text). */
    exclude: string;
    /**
     * How many candidates the first pass pulls in — the funnel's mouth. The pool
     * itself spends no model quota (one arXiv call, ~6s for 1000), so this is the
     * cheapest lever on recall.
     */
    poolSize: number;
    /** Mark each paper as “to read” the moment its download lands. */
    afterBacklog: boolean;
    /** Move each landed paper out of tmp/ into its own folder under 正式/. */
    afterPromote: boolean;
}
/** arXiv categories offered in the config. */
export declare const ARXIV_CATEGORIES: readonly ["cs.RO", "cs.AI", "cs.CV", "cs.LG", "eess.SY", "math.OC"];
/** First-pass pool sizes offered in the config (host clamps to 100..2000). */
export declare const POOL_SIZES: readonly [200, 500, 1000, 2000];
/** Time windows offered in the config (0 = any time). */
export declare const TIME_WINDOW_DAYS: readonly [7, 30, 90, 365, 0];
/** How many candidates a run shows, offered in the config. */
export declare const SHOW_COUNTS: readonly [5, 8, 12, 16, 20, 30];
/** Default first-pass pool: one arXiv call, ~6s, no model spend. */
export declare const DEFAULT_POOL_SIZE = 1000;
/** How many sessions stay parked; the least recently touched one is evicted. */
export declare const MAX_SESSIONS = 8;
/** How long a derived session title may be (before the locale placeholder). */
export declare const SESSION_TITLE_LIMIT = 26;
/** Default search configuration for a brand-new session. */
export declare function defaultConfig(): RecommendConfigDraft;
/**
 * What happened to a session's most recent attempt. `'running'` is live-only —
 * a reload never restores a phantom in-flight search (see `parseSessions`).
 */
export type RecommendPhase = 'idle' | 'running' | 'done' | 'stopped' | 'error';
/** One completed (fetch + rank) round as the session remembers it. */
export interface RecommendSessionResult {
    candidates: RecommenderCandidate[];
    /** The English phrases actually searched. */
    phrases: string[];
    scanned: number;
    dropped: number;
    failed: string[];
    /** Candidates a dead model batch left unparsed (dropped, shown as a warning). */
    unscored?: number;
    rounds: number;
    /** Candidates the first pass pulled in (the funnel's mouth). */
    pooled?: number;
    /** How many of those the title screen kept for the abstract pass. */
    titlePicked?: number;
}
/** One parked search: everything needed to resume it exactly where it stopped. */
export interface RecommendSession {
    id: string;
    /** User-given name; '' means “derive the label from the query”. */
    name: string;
    createdAt: number;
    updatedAt: number;
    query: string;
    phrasesText: string;
    cfg: RecommendConfigDraft;
    /** Serialized `provider\0model` key ('' while the model list is loading). */
    modelKey: string;
    /** Opaque thinking-intensity id ('' = follow the provider default). */
    effort: string;
    /** Last successful round, or null when none ever finished. */
    result: RecommendSessionResult | null;
    phase: RecommendPhase;
    /** Last error text (search or download), or null. */
    error: string | null;
    /**
     * Titles of papers the user already read, used as search seeds. Session-level
     * (not part of `cfg`): it is a per-search targeting choice, like the query.
     */
    seedTitles: string[];
    /** Checked candidate ids (kept per session so switching never clears them). */
    selected: string[];
    /**
     * Candidate ids the user marked “不对口” — hidden from the batch and remembered
     * for this session, so a re-run does not put the same paper back in front of
     * them. Reversible (the panel offers “恢复已忽略”).
     */
    dismissed: string[];
    /** Per-candidate download outcomes, keyed by candidate id. */
    statuses: Record<string, RecommendPickResult>;
}
/** The whole persisted store: every parked session plus the active one. */
export interface RecommendSessionsState {
    sessions: RecommendSession[];
    activeId: string;
}
/** A fresh, collision-resistant session id (no crypto dependency needed). */
export declare function newSessionId(now: number, rand?: () => number): string;
/** Build one empty session (optionally seeded by a query / config). */
export declare function createSession(now: number, init?: Partial<Pick<RecommendSession, 'query' | 'phrasesText' | 'cfg' | 'modelKey' | 'effort' | 'name'>>, rand?: () => number): RecommendSession;
/** A store holding exactly one empty session. */
export declare function emptyState(now: number, rand?: () => number): RecommendSessionsState;
/** The active session (null only for a malformed/empty store). */
export declare function activeSession(state: RecommendSessionsState): RecommendSession | null;
/**
 * The label shown for one session: the user's name, else the first line of the
 * query (truncated), else '' so the caller can substitute a localized
 * placeholder.
 */
export declare function sessionTitle(session: RecommendSession, limit?: number): string;
/** Coerce an untrusted config blob into a valid draft (never throws). */
export declare function normalizeConfig(raw: unknown): RecommendConfigDraft;
/**
 * Parse the persisted store. Returns null when there is nothing usable so the
 * caller can seed a fresh store (or migrate the legacy single-config blob).
 */
export declare function parseSessions(raw: string | null): RecommendSessionsState | null;
/** Serialize the store for localStorage. */
export declare function serializeSessions(state: RecommendSessionsState): string;
/**
 * Insert or replace one session in place (new sessions go to the front), then
 * enforce the capacity cap. Array order — not `updatedAt` — drives the list so
 * the rows never jump around while the user types in the active one.
 */
export declare function upsertSession(state: RecommendSessionsState, session: RecommendSession): RecommendSessionsState;
/** Merge a partial patch into one session (no-op when the id is unknown). */
export declare function patchSession(state: RecommendSessionsState, id: string, patch: Partial<RecommendSession>): RecommendSessionsState;
/** Rename one session (blank falls back to the derived query title). */
export declare function renameSession(state: RecommendSessionsState, id: string, name: string): RecommendSessionsState;
/**
 * Remove one session. Removing the active one activates the next most recently
 * touched; removing the last one leaves a fresh empty session behind so the
 * panel always has something to render.
 */
export declare function removeSession(state: RecommendSessionsState, id: string, now: number, rand?: () => number): RecommendSessionsState;
/** Switch the active session (unknown ids are ignored). */
export declare function setActiveSession(state: RecommendSessionsState, id: string): RecommendSessionsState;
/**
 * Hide one candidate from a session's batch and remember it, so a re-run does
 * not put the same paper back in front of the user.
 *
 * The candidate is also unchecked: leaving it selected would silently keep it in
 * “下载所选”, which is the opposite of what “不对口” means.
 */
export declare function dismissCandidate(state: RecommendSessionsState, id: string, candidateId: string): RecommendSessionsState;
/** Forget every dismissal of one session (the “恢复已忽略” action). */
export declare function restoreDismissed(state: RecommendSessionsState, id: string): RecommendSessionsState;
//# sourceMappingURL=recommend-sessions.d.ts.map