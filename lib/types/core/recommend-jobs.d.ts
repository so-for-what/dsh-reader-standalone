/**
 * recommend-jobs: the pure half of the *background* “find papers” run.
 *
 * A search used to live and die with one browser connection: the panel opened
 * an SSE stream, the host linked `req.on('close')` to the run's AbortSignal, and
 * the browser aborted the stream whenever the panel was closed (Esc, switching
 * to another reader view, a page reload). Closing the panel therefore *killed*
 * the search, and whatever the panel had not yet received was lost — the user
 * saw “stopped” with an empty candidate list.
 *
 * A job decouples the two: the run belongs to the **host** (a keyed record with
 * its own event log), and a browser connection is merely a **subscriber** that
 * can come and go. Dropping a subscriber never touches the run; coming back
 * replays everything it missed from a sequence number.
 *
 * This module is pure — ids, clock and randomness are injected — so the event
 * log's rules (monotonic seq, progress trimming, terminal states, and the
 * “a reload must not resurrect a running job” rule) are unit-testable without a
 * server or a browser. The live registry (subscribers, aborts, disk) lives in
 * `src/host/recommend-jobs.ts`.
 * @module dsh-reader/core/recommend-jobs
 */
import type { RecommendPickResult, RecommendRoundResult } from './types.ts';
/** Lifecycle of one background run. */
export type RecommendJobStatus = 'running' | 'done' | 'error' | 'stopped';
/**
 * What a job is doing. Both kinds share the same log/registry machinery, and
 * both must outlive the browser connection that started them — a download is
 * just as bad to lose as a search (the user picked papers, walked away, and the
 * files silently never landed).
 */
export type RecommendJobKind = 'search' | 'download';
/**
 * A progress frame as the job log stores it. Deliberately looser than the
 * host's `RecommendProgress` union: the union grows (a new funnel stage must not
 * invalidate logs written by the previous build), and the client only ever needs
 * a stage tag plus its human-readable message.
 */
export interface RecommendJobProgress {
    stage: string;
    message: string;
    round?: number;
    completed?: number;
    done?: number;
    total?: number;
}
/** One entry of a job's ordered event log. `seq` is 1-based and gap-free. */
export type RecommendJobEvent = {
    seq: number;
    kind: 'progress';
    progress: RecommendJobProgress;
} | {
    seq: number;
    kind: 'result';
    result: RecommendRoundResult;
} | {
    seq: number;
    kind: 'item';
    item: RecommendPickResult;
} | {
    seq: number;
    kind: 'done';
} | {
    seq: number;
    kind: 'stopped';
} | {
    seq: number;
    kind: 'error';
    message: string;
};
/** An event before the log assigns it a sequence number. */
export type RecommendJobEventInput = {
    kind: 'progress';
    progress: RecommendJobProgress;
} | {
    kind: 'result';
    result: RecommendRoundResult;
} | {
    kind: 'item';
    item: RecommendPickResult;
} | {
    kind: 'done';
} | {
    kind: 'stopped';
} | {
    kind: 'error';
    message: string;
};
/** The terminal outcome of a run (the only events that end a subscription). */
export type RecommendJobOutcome = Extract<RecommendJobEventInput, {
    kind: 'result' | 'done' | 'stopped' | 'error';
}>;
/** One background run as the host holds it. */
export interface RecommendJob {
    id: string;
    /** Search or download — decides how a subscriber applies the events. */
    kind: RecommendJobKind;
    /** Workspace root the run was started for (the panel matches on it). */
    cwd: string;
    /**
     * The panel session that started it. This is what lets a re-opened panel
     * re-attach the run to the exact parked session it belongs to.
     */
    sessionId: string;
    /** The user's query, for the job list (no model prompt is kept here). */
    query: string;
    /**
     * Download jobs only: the candidate ids the batch was asked to fetch. Together
     * with the `item` events it tells a re-opened panel what is still in flight.
     */
    pickIds: string[];
    status: RecommendJobStatus;
    startedAt: number;
    updatedAt: number;
    /** Highest sequence number handed out so far (0 = nothing emitted yet). */
    lastSeq: number;
    /** Latest progress frame, kept even after the log trims older ones. */
    progress: RecommendJobProgress | null;
    result: RecommendRoundResult | null;
    error: string | null;
    events: RecommendJobEvent[];
}
/** What the job list route returns — enough to re-attach, small enough to poll. */
export interface RecommendJobSummary {
    id: string;
    kind: RecommendJobKind;
    cwd: string;
    sessionId: string;
    query: string;
    status: RecommendJobStatus;
    startedAt: number;
    updatedAt: number;
    progress: RecommendJobProgress | null;
    error: string | null;
    /** Whether a `result` event exists (its payload comes over the stream). */
    hasResult: boolean;
    /**
     * Candidate ids this download job has already produced an outcome for. Lets a
     * re-opened panel tell “this session is missing results I have on disk” from
     * “nothing to recover” without replaying every parked job.
     */
    itemIds: string[];
    /**
     * Candidate ids still in flight (download jobs only): the batch's picks minus
     * `itemIds`. This is the set a re-opened panel shows as “downloading” — the
     * reverse of `itemIds`, which is why inferring it from `itemIds` lit up the
     * finished papers and hid the running ones.
     */
    pendingIds: string[];
    lastSeq: number;
}
/** How many progress frames a job keeps (the log is a UI aid, not an audit). */
export declare const JOB_PROGRESS_CAP = 24;
/** How many finished jobs stay parked on disk / in memory. */
export declare const JOB_LIMIT = 12;
/** Terminal states — a subscriber of such a job replays and then stops. */
export declare function isTerminalStatus(status: RecommendJobStatus): boolean;
/** A fresh job id (no crypto dependency; the host keys jobs per process). */
export declare function newJobId(now: number, rand?: () => number): string;
/** Build one running job. */
export declare function createRecommendJob(init: {
    id: string;
    kind?: RecommendJobKind;
    cwd: string;
    sessionId: string;
    query: string;
    pickIds?: readonly string[];
}, now: number): RecommendJob;
/**
 * Append one event, assigning the next sequence number. Pure: the caller swaps
 * the returned job into its registry (a shared mutable log is exactly what makes
 * “who saw which event” impossible to reason about once subscriptions overlap).
 */
export declare function appendJobEvent(job: RecommendJob, event: RecommendJobEventInput, now: number): RecommendJob;
/**
 * Close one run. Returns the job plus the terminal event to broadcast, so the
 * caller never has to re-derive “what do subscribers see” separately from “what
 * is stored”.
 */
export declare function settleJob(job: RecommendJob, outcome: RecommendJobOutcome, now: number): RecommendJob;
/** Shrink one job to what the list route / the disk needs. */
export declare function summarizeJob(job: RecommendJob): RecommendJobSummary;
/**
 * Storage form: drop the transient progress frames (keep the newest one, which
 * makes a restored job list readable) and demote `running` to `stopped`.
 *
 * The demotion is the same rule the client applies to its parked sessions: a
 * `dsh web` restart kills every in-flight run, so a job file that still claimed
 * `running` would make the panel wait forever for events that can never come.
 */
export declare function jobForStorage(job: RecommendJob): RecommendJob;
/** Serialize the parked jobs for `<storageDir>/recommend-jobs-<hash>.json`. */
export declare function serializeJobs(jobs: readonly RecommendJob[]): string;
/** Parse the parked jobs file; anything unreadable degrades to an empty list. */
export declare function parseJobsFile(raw: string | null): RecommendJob[];
/**
 * Enforce the job cap. Running jobs are never evicted (the user is watching
 * them); among the rest the least recently touched go first.
 */
export declare function capJobs(jobs: readonly RecommendJob[], limit?: number): RecommendJob[];
//# sourceMappingURL=recommend-jobs.d.ts.map