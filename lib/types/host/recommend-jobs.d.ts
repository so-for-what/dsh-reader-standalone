/**
 * recommend-jobs (host): the live registry behind the background “find papers”
 * run — start / subscribe / stop, memory-first with a disk mirror.
 *
 * Why this exists: the recommender used to be a bare SSE route whose AbortSignal
 * was wired to the browser connection (`req.on('close')`). Closing the panel
 * (Esc, opening another reader view, a reload) therefore aborted the run inside
 * the host, and the few events the panel had received were all that survived.
 *
 * Here the run owns itself. `start()` returns a job id immediately and keeps
 * going in the background; an HTTP connection is only a *subscriber*, so
 * dropping one (closing the panel, reloading, changing views) costs nothing —
 * the log keeps growing and the next subscriber replays it from its own
 * sequence number. Results land in the job, and the job list lets a freshly
 * opened panel re-attach to whatever is still running for its workspace.
 *
 * The registry is per-process and mirrors to `<storageDir>/recommend-jobs.json`
 * so a `dsh web` restart is honest about it: on reload every `running` job is
 * demoted to `stopped` (see `jobForStorage`) instead of leaving the panel
 * waiting forever on events that can no longer come.
 * @module dsh-reader/host/recommend-jobs
 */
import type { DownloadAfter, RecommendConfig, RecommendPick } from '../core/types.ts';
import { type RecommendJob, type RecommendJobEvent, type RecommendJobSummary } from '../core/recommend-jobs.ts';
import type { RecommendService } from './recommend.ts';
/**
 * How many of one batch's papers download at the same time.
 *
 * Measured on this machine: arXiv serves through a SIN CDN edge at 20–75 KB/s,
 * and four parallel range requests summed to *less* total throughput than one
 * (57 KB/s vs 75 KB/s) — the cap is on the whole link, not on a single
 * connection, so extra workers only divide the same bandwidth while adding
 * retransmit overhead. Two keeps a stalled transfer from blocking the batch
 * while avoiding a three-way race on a link this thin.
 */
export declare const DOWNLOAD_CONCURRENCY = 2;
/** Everything one background search needs (the route has already validated it). */
export interface RecommendJobStartInput {
    cwd: string;
    /** The panel session that owns this run (lets a re-opened panel re-attach). */
    sessionId: string;
    config: RecommendConfig;
    provider: string;
    model: string;
    reasoningEffort?: string;
}
/** Everything one background download batch needs. */
export interface RecommendDownloadStartInput {
    cwd: string;
    /** The panel session that owns the batch (lets a re-opened panel re-attach). */
    sessionId: string;
    picks: readonly RecommendPick[];
    /**
     * Optional conveniences to apply to each file the moment it lands (mark it
     * “to read”, move it into `正式/`). The batch still succeeds if they fail.
     */
    after?: DownloadAfter;
}
/**
 * What the surrounding services know about a paper a download just wrote.
 *
 * The file operation can only see a filename; the recommender knows the real
 * title and where it came from, and that is what the library index should say.
 */
export interface RecommendJobMeta {
    /** The candidate's title, as surfaced by the source. */
    title?: string;
    /** The source the candidate came from (arXiv / Hugging Face Daily / …). */
    source?: string;
}
/**
 * Optional collaborators for the post-download steps.
 *
 * Deliberately plain callbacks rather than injected services: this registry must
 * not depend on the library services, and a broken hook must never fail a
 * download (the service guards the call, and every hook must not throw).
 */
export interface RecommendJobHooks {
    /**
     * Called once per landed paper, before any post-download step moves it.
     *
     * The download itself is a plain file write, so this is the only place a
     * paper's landing can be noticed at all: hooks that need to record it (the
     * staging list does) must not depend on the user opting into promotion.
     */
    onLanded?: (cwd: string, rel: string, meta: RecommendJobMeta) => Promise<void>;
    /**
     * Called once per landed paper, BEFORE its outcome is reported.
     * @returns the new library-relative path when the file moved, else null.
     */
    onSaved?: (cwd: string, rel: string, after: DownloadAfter, meta: RecommendJobMeta) => Promise<string | null>;
}
/** Result of `start`: a job id to follow, or why the run could not be launched. */
export type RecommendJobStartResult = {
    ok: true;
    job: RecommendJobSummary;
} | {
    ok: false;
    message: string;
};
/** One subscriber: called for every event with `seq > from`. */
export type RecommendJobListener = (event: RecommendJobEvent) => void;
/** Unsubscribe handle returned by `subscribe`. */
export type RecommendJobUnsubscribe = () => void;
export declare class RecommendJobService {
    private readonly recommend;
    private readonly storageDir?;
    /**
     * Called once per run when it reaches a terminal state, after subscribers
     * have seen the closing event. Deliberately a plain callback rather than a
     * cordis dependency: this service must not know whether any notification
     * plugin is composed, and a throwing observer must not disturb a run.
     */
    private readonly onSettled?;
    /**
     * Post-download conveniences (optional). Kept as callbacks so this registry
     * has no dependency on the library services, and so a failing hook cannot
     * fail a run.
     */
    private readonly hooks?;
    private readonly jobs;
    private readonly listeners;
    private readonly aborts;
    private loaded;
    /** Serializes disk writes so two finishing jobs never interleave a save. */
    private writeChain;
    constructor(recommend: RecommendService, storageDir?: string | undefined, 
    /**
     * Called once per run when it reaches a terminal state, after subscribers
     * have seen the closing event. Deliberately a plain callback rather than a
     * cordis dependency: this service must not know whether any notification
     * plugin is composed, and a throwing observer must not disturb a run.
     */
    onSettled?: ((job: RecommendJob) => void) | undefined, 
    /**
     * Post-download conveniences (optional). Kept as callbacks so this registry
     * has no dependency on the library services, and so a failing hook cannot
     * fail a run.
     */
    hooks?: RecommendJobHooks | undefined);
    /** Path of the mirror (test-injectable, like the other reader stores). */
    private jobsPath;
    /** Read the mirror once per process (cheap; a missing file is normal). */
    private load;
    /** Mirror the parked jobs. Best-effort — a failure must never fail a run. */
    private persist;
    /**
     * Launch one SEARCH in the background.
     *
     * Starting a second search for the same panel session stops the first: two
     * live searches for one session would silently double the model spend and race
     * to write their results into the same parked session.
     */
    startSearch(input: RecommendJobStartInput): Promise<RecommendJobStartResult>;
    /**
     * Enforce the parked-job cap in memory as well as on disk. Without it a long
     * session of re-runs would keep every job (and its candidate list) alive in
     * the host process; running jobs are never evicted (someone is watching them).
     */
    private evict;
    /**
     * Launch one DOWNLOAD batch in the background.
     *
     * Deliberately a separate entry point from `startSearch`, with two differences
     * that matter:
     *
     * - a download batch never cancels an earlier one (the user may pick a second
     *   paper while the first is still coming down — that used to be impossible
     *   because the panel held a single `downloading` flag for the whole session);
     * - progress is reported PER PAPER (`item` events), so each card flips to
     *   “saved” as its own file lands instead of the whole list waiting for the
     *   slowest one.
     */
    startDownload(input: RecommendDownloadStartInput): Promise<RecommendJobStartResult>;
    /** Drive one download batch to its terminal event (never throws). */
    private runDownload;
    /**
     * Tell the observers that one paper landed, before anything moves it.
     *
     * Failures are swallowed for the same reason as `applyAfter`: the file is on
     * disk, and a bookkeeping hook is never worth reporting a failed download.
     */
    private applyLanded;
    /**
     * Apply one batch's post-download conveniences to a paper that just landed.
     *
     * Returns the (possibly relocated) outcome. Every failure is swallowed on
     * purpose: the file IS on disk, so reporting it as a failed download would be
     * a lie, and “mark as to-read” is never worth that lie.
     */
    private applyAfter;
    /** Drive one search run to its terminal event (never throws). */
    private run;
    /** Append one event to a job, then hand it to every subscriber. */
    private emit;
    /**
     * Replay a job's log from `fromSeq` and keep streaming it. Returns null when
     * the job is unknown, else an unsubscribe handle.
     *
     * Replay and registration happen in one synchronous block: the log is only
     * ever appended from the same event loop turn, so no event can slip between
     * "replayed everything older" and "now listening".
     */
    subscribe(jobId: string, fromSeq: number, onEvent: RecommendJobListener): RecommendJobUnsubscribe | null;
    /** Ask a run to stop (its terminal `stopped` event is emitted by `run`). */
    stop(jobId: string): boolean;
    /** The jobs of one workspace, newest first (all of them when cwd is omitted). */
    list(cwd?: string): RecommendJobSummary[];
    /** Snapshot of one job (the stream route uses it for its `from` default). */
    get(jobId: string): RecommendJob | null;
}
//# sourceMappingURL=recommend-jobs.d.ts.map