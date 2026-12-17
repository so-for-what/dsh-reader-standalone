/**
 * AI tagging service (host): run the model over untagged papers and persist the
 * resulting links into the research map.
 *
 * Follows the `recommend-jobs` / `ask-jobs` precedent, with one simplification
 * that is a deliberate choice rather than an omission: a tagging run is short
 * (one model call per batch of papers, seconds not minutes) and it writes to the
 * map incrementally, so the run does NOT need to survive the browser connection
 * — but it also must not be killed by it, which is why it runs detached from the
 * request (`void run()`) exactly like the other two registries.
 *
 * @module dsh-reader/host/research-tagging
 */
import { type TaggingJob, type TaggingJobEvent } from '../core/research-tagging.ts';
import type { TextService } from './text.ts';
import type { LlmService } from './llm.ts';
import type { ReadtimeService } from './readtime.ts';
import type { ResearchMapService } from './research-map.ts';
/** Papers per model call (keeps one prompt comfortably inside a context). */
export declare const TAGGING_BATCH = 6;
/**
 * Batches processed at once. Serial batches mean ~8 round trips for a 45-paper
 * library, and the batches are independent — waiting on them one by one is pure
 * latency (the recommend funnel learned this: serial 476s → concurrent 113s).
 * Kept below the fetcher's 4 because each batch also persists the map, and one
 * writer at a time keeps the map file honest.
 */
export declare const TAGGING_CONCURRENCY = 2;
/** Collaborators a tagging run needs. */
export interface TaggingDeps {
    llm: LlmService;
    text: TextService;
    readtime: ReadtimeService;
    researchMap: ResearchMapService;
}
/** Subscribe callback (receives replayed events first). */
export type TaggingListener = (event: TaggingJobEvent) => void;
/**
 * Tagging-run registry.
 */
export declare class ResearchTaggingService {
    private readonly deps;
    private readonly storageDir;
    private readonly jobs;
    private readonly listeners;
    private readonly controllers;
    /** Serialises map writes: concurrent workers share one map object, so two
     *  overlapping writes would duplicate I/O without adding information. */
    private writeChain;
    private seq;
    /**
     * @param deps - model, library, readtime and map collaborators.
     * @param storageDir - where the job log is persisted.
     */
    constructor(deps: TaggingDeps, storageDir?: string);
    private jobsPath;
    private loadStored;
    private saveStored;
    /** List this workspace's tagging jobs (most recent last). */
    list(cwd: string): Promise<TaggingJob[]>;
    /**
     * Subscribe to a job: replay every recorded event, then stream live ones.
     * @returns an unsubscribe callback.
     */
    subscribe(jobId: string, fromSeq: number, listener: TaggingListener): () => void;
    private emit;
    /** Stop one running job (the only path that aborts). */
    stop(cwd: string, jobId: string): boolean;
    /**
     * Start a tagging run over every read-but-untagged paper.
     *
     * Returns the job id immediately; the work continues in the background. Model
     * provider/model come from the client so the user picks what spends their
     * quota (same contract as the recommend panel).
     */
    start(cwd: string, provider: string, model: string): Promise<TaggingJob>;
    /** The background loop (never awaited by the route). */
    private run;
    /** Read a paper's title and head-of-document text (best effort). */
    private describe;
}
//# sourceMappingURL=research-tagging.d.ts.map