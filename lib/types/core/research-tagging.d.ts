/**
 * AI tagging for the research map: turn a paper's title+abstract into links to
 * EXISTING research questions, plus the weekly report writer.
 *
 * Deliberate design limits (see AGENTS.md):
 * - **The model may not mint new questions.** It picks among the ones the human
 *   already wrote. The question layer IS the user's research judgment; letting a
 *   model append near-duplicates there would rot the map within weeks. If
 *   nothing fits, the honest answer is "none" — the paper stays untagged and
 *   shows up in the panel's worklist.
 * - **Stance is a hint, not a verdict.** A model reading a title+abstract can
 *   guess that a paper is background material, but "supports my argument" is the
 *   reader's own claim. Auto tags therefore land as `borrows` / `background`
 *   only; `supports` and `challenges` are manual. The panel shows who tagged
 *   what so a human can promote or override.
 *
 * All functions here are pure — the host service only runs the model and
 * persists, the client only renders.
 * @module dsh-reader/core/research-tagging
 */
import type { ResearchMapFile, ResearchStance } from './research-map.ts';
import type { ReadtimeRecord } from './readtime.ts';
/** Stances the model is allowed to assign on its own. */
export declare const AUTO_STANCES: readonly ResearchStance[];
/** One paper the run should look at. */
export interface TaggingTarget {
    rel: string;
    title: string;
    /** First ~1200 chars of the paper's text (abstract lives here). */
    abstract: string;
}
/** The model's answer for one paper. */
export interface TaggingVerdict {
    rel: string;
    /** Question ids the paper serves (may be empty when nothing fits). */
    questionIds: string[];
    stance: ResearchStance;
}
/** A tagging job's lifecycle. */
export type TaggingJobStatus = 'running' | 'done' | 'stopped' | 'failed';
/** Events a subscriber sees (single increasing `seq`, replayable). */
export type TaggingJobEvent = {
    seq: number;
    kind: 'progress';
    done: number;
    total: number;
    rel: string;
    verdict: TaggingVerdict | null;
} | {
    seq: number;
    kind: 'done';
    tagged: number;
    skipped: number;
} | {
    seq: number;
    kind: 'stopped';
    tagged: number;
} | {
    seq: number;
    kind: 'error';
    message: string;
};
/** One in-flight tagging run. */
export interface TaggingJob {
    id: string;
    cwd: string;
    status: TaggingJobStatus;
    done: number;
    total: number;
    tagged: number;
    skipped: number;
    events: TaggingJobEvent[];
    seq: number;
    startedAt: number;
    finishedAt: number | null;
    error: string | null;
}
/** An event before the host stamps its sequence number. */
export type TaggingEventInput = {
    kind: 'progress';
    done: number;
    total: number;
    rel: string;
    verdict: TaggingVerdict | null;
} | {
    kind: 'done';
    tagged: number;
    skipped: number;
} | {
    kind: 'stopped';
    tagged: number;
} | {
    kind: 'error';
    message: string;
};
/** Progress snapshots kept per job (terminal events are never trimmed). */
export declare const TAGGING_PROGRESS_CAP = 200;
/** Create a running job. */
export declare function createTaggingJob(id: string, cwd: string, total: number, nowMs: number): TaggingJob;
/** Append one event, trimming old progress frames but never terminal ones. */
export declare function appendTaggingEvent(job: TaggingJob, event: TaggingEventInput): TaggingJobEvent;
/** Move a job to its terminal state and stamp the summary counters. */
export declare function settleTaggingJob(job: TaggingJob, status: Exclude<TaggingJobStatus, 'running'>, nowMs: number, message?: string): void;
/**
 * Snapshot for storage: a `running` job from a previous process is a lie (dsh
 * web restart kills the loop), so it is downgraded rather than replayed forever.
 */
export declare function taggingJobForStorage(job: TaggingJob): TaggingJob;
/** Parse the model's JSON answer into verdicts, anchored to `targets`. */
export declare function parseTaggingResult(raw: string, targets: readonly TaggingTarget[], questions: readonly {
    id: string;
}[]): TaggingVerdict[];
/** Build the prompt: existing questions only, index-anchored answers. */
export declare function buildTaggingPrompt(targets: readonly TaggingTarget[], map: ResearchMapFile): {
    system: string;
    user: string;
};
/**
 * Render one week's research-map digest as markdown.
 *
 * Content rules (each answers a question a bare time total cannot):
 * - **where the time went** — top questions this week, with share and week-over-week delta
 * - **what emerged** — questions whose createdAt falls inside the week
 * - **what went cold** — questions past `QUESTION_IDLE_DAYS` that used to be active
 * - **anchor drift** — the 30d-vs-prior-30d shift, which is the "did I move" signal
 */
export declare function weeklyReport(map: ResearchMapFile, records: Readonly<Record<string, ReadtimeRecord>>, nowMs: number, days?: number): string;
//# sourceMappingURL=research-tagging.d.ts.map