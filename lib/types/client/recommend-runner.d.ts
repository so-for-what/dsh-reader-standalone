/**
 * recommend-runner: the piece that makes a “find papers” search survive its
 * panel.
 *
 * Background: the panel used to own the search. It opened the SSE stream, and
 * closing it (Esc, opening another reader view, reloading the page) aborted the
 * stream — and the host used to tie the run's AbortSignal to that connection, so
 * the search died with the panel and the candidates it had already found were
 * gone.
 *
 * The host now runs the search as a job (see `src/host/recommend-jobs.ts`). This
 * module is the client half of that deal:
 *
 * - it is a **module-level singleton**, so unmounting the panel never interrupts
 *   an in-flight subscription (a component-scoped effect would be torn down with
 *   the component — the exact failure being fixed);
 * - it **files results into the parked-session store** through a sink: while the
 *   panel is open the sink updates React state, and while it is closed the sink
 *   writes `localStorage` directly, so a re-opened panel is already up to date;
 * - it can **re-attach** to a job it never saw start (`resume`), which is what
 *   makes a page reload recoverable: the host replays the log from the beginning.
 * @module dsh-reader/client/recommend-runner
 */
import type { DownloadAfter, RecommendConfig, RecommendPick, RecommendRoundResult } from '../core/types.ts';
import type { RecommendSession, RecommendSessionResult } from './recommend-sessions.ts';
/** A change to apply to one parked session (value or a function of its latest state). */
export type RecommendSessionPatch = Partial<RecommendSession> | ((current: RecommendSession) => Partial<RecommendSession>);
/** Where one run files its events (React state when open, disk when closed). */
export interface RecommendRunnerSink {
    /** Merge a change into one parked session. */
    patch(sessionId: string, patch: RecommendSessionPatch): void;
}
/**
 * What the UI renders from: which sessions are running right now, and the last
 * progress line of each.
 *
 * Keyed by session on purpose. The panel used to hold a single `runningId`, so
 * starting a second session's search made the first one look stopped (its stop
 * button and progress line vanished) even though its host job kept running —
 * users read that as “only one search can run at a time”. One entry per session
 * makes concurrent runs visible for what they are.
 */
export interface RecommendRunnerSnapshot {
    /** sessionId → newest progress message ('' = running, nothing reported yet). */
    running: Record<string, string>;
    /**
     * `downloadKey(sessionId, candidateId)` → true while its PDF is being fetched.
     *
     * Keyed by BOTH the session and the candidate: a session can have several
     * downloads in flight and each card owns its own state, but candidate ids are
     * arXiv ids shared across sessions (two sessions can surface the same paper),
     * so omitting the session made one session's download grey out — and be
     * stoppable from — the other session's identical card.
     */
    downloading: Record<string, true>;
    /** How many searches are being followed (toolbar badge). */
    count: number;
}
/** The composite key one in-flight download is tracked under. */
export declare function downloadKey(sessionId: string, candidateId: string): string;
/** What `start` needs: the HTTP payload plus the session that owns the run. */
export interface RecommendRunRequest {
    cwd: string;
    sessionId: string;
    config: RecommendConfig;
    provider: string;
    model: string;
    reasoningEffort?: string;
}
/**
 * Turn one host round result into the session's stored shape.
 *
 * Lives here (not in the panel) because the runner is what applies it, and a
 * background run must produce exactly the same session record as a foreground
 * one.
 */
export declare function toSessionResult(result: RecommendRoundResult): RecommendSessionResult;
declare class RecommendRunner {
    private sink;
    /** Live subscriptions by session id (one run per parked session). */
    private readonly runs;
    /** Latest progress line per session, so a re-opened panel shows it again. */
    private readonly messages;
    /** Download batches by local run id (several may be in flight at once). */
    private readonly downloads;
    private downloadSeq;
    private readonly listeners;
    private readonly api;
    /** Cached so `useSyncExternalStore` sees a stable reference between changes. */
    private snapshot;
    /**
     * Subscribe to “is anything running” changes (for `useSyncExternalStore`).
     * The reader's toolbar uses it to keep a background search visible after its
     * panel is closed — silently spending model quota is exactly what a user must
     * be able to see.
     */
    subscribe: (listener: () => void) => (() => void);
    /** The current running set (stable reference; rebuilt only on real changes). */
    getSnapshot: () => RecommendRunnerSnapshot;
    /** Rebuild the cached snapshot and wake every subscriber. */
    private publish;
    /** The panel registers here while it is mounted (null on unmount). */
    setSink(sink: RecommendRunnerSink | null): void;
    /** Whether a search of this session is being followed right now. */
    isRunning(sessionId: string): boolean;
    /**
     * Drop every subscription without touching the runs.
     *
     * This is what a page reload does implicitly (the whole JS context goes away),
     * so tests use it to reproduce exactly that. The host jobs keep going — that
     * is the point — and a later `resume` picks them up again.
     */
    detachAll(): void;
    /**
     * Launch one search in the background and follow it.
     *
     * Resolves as soon as the job id is known; the following happens on its own,
     * filing every later event into the session store whether or not the panel
     * still exists.
     */
    start(request: RecommendRunRequest): Promise<void>;
    /** Stop the session's run (host side) and drop the local subscription. */
    stop(sessionId: string): void;
    /**
     * Launch one download batch in the background and follow it.
     *
     * Several batches (and single papers) may run at once, in the same session:
     * each batch carries its own pending set, so every card shows its own state.
     * The batch is registered BEFORE the request goes out so the card flips to
     * “downloading” the instant the button is pressed.
     */
    startDownload(request: {
        cwd: string;
        sessionId: string;
        picks: readonly RecommendPick[];
        after?: DownloadAfter;
    }): Promise<void>;
    /** Follow one download batch until it finishes (or we are torn down). */
    private followDownload;
    /** Map one download event onto the parked session. */
    private applyDownload;
    /**
     * Stop the download batch a candidate belongs to (no-op when it is not being
     * downloaded). The transfer already in flight is aborted too, so stopping
     * really stops rather than just going quiet.
     *
     * Scoped by session: candidate ids are shared across sessions (the same arXiv
     * paper can appear in two searches), so without it one session's stop button
     * could cancel the other session's batch.
     */
    stopDownload(sessionId: string, candidateId: string): void;
    /**
     * Forget one session entirely: drop its subscriptions AND stop its host runs.
     *
     * `stop()`/`stopDownload()` are per-run “the user wants this to end”; this is
     * “the session no longer exists” (the panel deleted it). Without it a deleted
     * session kept a job burning model quota with nothing on screen to stop it,
     * and the toolbar badge counted a search the user could no longer reach.
     */
    abandon(sessionId: string): void;
    /**
     * Re-attach to whatever the host is still running for this workspace.
     *
     * Called when the panel opens: after a reload (or after the panel was closed
     * long enough for its memory to be gone) this is the only way back to a run
     * that is still burning real model quota in the background.
     */
    resume(cwd: string, sessions: readonly RecommendSession[]): Promise<void>;
    /** Whether a download batch is already being followed (no double subscribe). */
    private hasDownload;
    /** Follow one job until it reaches a terminal event (or we detach). */
    private follow;
    /** Drop a local subscription without touching the host-side run. */
    private detach;
    /** Map one job event onto the parked session. */
    private apply;
    /**
     * File one change into the store. With the panel mounted the sink owns both
     * React state and the persisted blob; with the panel gone this writes the blob
     * directly, which is what keeps a closed panel's run from losing its result.
     */
    private file;
}
/** The one runner (module-level on purpose: it must outlive the panel). */
export declare const recommendRunner: RecommendRunner;
export {};
//# sourceMappingURL=recommend-runner.d.ts.map