/**
 * Ask-job service (host): the registry behind background AI generation.
 *
 * Precedent: `src/host/recommend-jobs.ts`. Same shape, same reason — a run must
 * outlive the browser connection that started it. The three properties that
 * matter, all of them learned the hard way on the search side:
 *
 * 1. **`start` returns immediately** and the run continues in the background.
 *    Nothing in this file aborts a run because a socket closed.
 * 2. **`subscribe` replays then listens** (synchronously, before any await, so
 *    no frame can slip between the snapshot and the live stream).
 * 3. **Only `stop` aborts.** A dropped subscriber is just a dropped view; the
 *    answer keeps being written to disk, and the panel re-attaches on reopen.
 *
 * Slots: one run per `askOwnerKey`. Starting a second run in the same slot stops
 * the first (two runs writing the same answer turn would burn quota to overwrite
 * each other), while different slots — the ask tab, translate, template,
 * summarize — are fully independent, which is what "decouple the modes" means
 * mechanically.
 *
 * @module dsh-reader/host/ask-jobs
 */
import { type AskJob, type AskJobEvent, type AskJobOwner, type AskJobRequest, type AskJobSummary } from '../core/ask-jobs.ts';
import type { LlmService } from './llm.ts';
/** Collaborators notified about terminal states. */
export interface AskJobHooks {
    /**
     * Called once a job reaches its terminal state, after its subscribers saw the
     * terminal frame.
     *
     * The summarize run uses it to write `<pdf>.summary.md`: that file must land
     * even when nobody is watching — which is the whole point of a job.
     */
    onSettled?: (job: AskJob) => Promise<void> | void;
}
/** One run to start. */
export interface AskJobStartInput {
    cwd: string;
    pdf: string;
    owner: AskJobOwner;
    request: AskJobRequest;
}
/** The background AI generation registry. */
export declare class AskJobService {
    private readonly llm;
    private readonly storageDir;
    private readonly hooks;
    private readonly jobs;
    private readonly listeners;
    private readonly aborts;
    /** Serialises persistence so two runs cannot interleave a partial write. */
    private writeChain;
    constructor(llm: LlmService, storageDir?: string, hooks?: AskJobHooks);
    /** The file every job is mirrored to (survives a host restart). */
    private file;
    /** Read the parked jobs, demoting anything that was still running. */
    private load;
    /** Mirror the registry to disk (best-effort; a failed write is not fatal). */
    private persist;
    /** Replace one job's stored state and notify its subscribers. */
    private update;
    /**
     * Start a run (returns at once; the work happens in the background).
     *
     * A run already occupying the same slot is stopped first, so a re-run replaces
     * it instead of racing it.
     */
    start(input: AskJobStartInput): Promise<AskJobSummary>;
    /**
     * Drive one job to its terminal state (never throws).
     *
     * Reads the job from the map each step rather than closing over a stale value:
     * `stop` and `update` both replace the stored object.
     */
    private run;
    /**
     * Watch one run: the accumulated output first, then live frames.
     *
     * The first frame is always the full text so far, so a subscriber that arrives
     * mid-answer (or after it finished) needs no delta log to catch up. Returns
     * `null` for an unknown job (evicted, or the host restarted) so the caller can
     * report that instead of waiting forever.
     */
    subscribe(jobId: string, listener: (event: AskJobEvent) => void): (() => void) | null;
    /** One job's current state (null when unknown). */
    get(jobId: string): AskJob | null;
    /** The workspace's runs, newest first (the panel resumes from this). */
    list(cwd: string): AskJobSummary[];
    /** Abort a run. Returns whether anything was still running. */
    stop(jobId: string): boolean;
    /**
     * Resolve once every queued store write has landed.
     *
     * For callers that need the disk to be current before acting — tests tearing
     * the store directory down, or a shutdown path that wants the verdicts on
     * disk without waiting on a timer.
     */
    whenIdle(): Promise<void>;
    /** How many runs are in flight (the toolbar badge). */
    runningCount(): number;
}
//# sourceMappingURL=ask-jobs.d.ts.map