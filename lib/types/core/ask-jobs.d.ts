/**
 * Ask-job model (pure): the state of one AI generation owned by the host.
 *
 * Why jobs exist at all: a generation used to be a request whose life and death
 * were the browser connection's. Closing the reader — or just switching to
 * another document — aborted the model mid-sentence, and the half-written answer
 * had nowhere to live. That also forced one shared "last run" slot onto the
 * sidebar, so running a template wiped the ask tab's regenerate and a single
 * global `loading` disabled every mode at once.
 *
 * A job fixes both by making the run host-owned state:
 *
 * - `owner` names the slot the run belongs to (the ask tab of one thread, or one
 *   single-shot mode). Slots are independent: starting a template run does not
 *   touch the ask slot, and two slots may run at the same time.
 * - `text` is the accumulated output, so a late subscriber syncs with one
 *   snapshot frame instead of replaying hundreds of token deltas.
 * - the job outlives its subscribers. Detaching is not stopping; only `stop` is.
 *
 * No Node or DOM APIs — fully unit-testable.
 * @module dsh-reader/core/ask-jobs
 */
import type { AskMode, ReaderScope, ReaderTemplateKey } from './types.ts';
/** Which surface owns a run: the ask tab (one thread) or a single-shot mode. */
export type AskJobOwner = {
    tab: 'ask';
    /** The thread the round belongs to (lets a re-opened panel re-attach). */
    threadId: string;
    /** The answer turn the deltas are written into. */
    answerTurnId: string;
} | {
    tab: 'single';
    /** translate / template / summarize — one independent slot each. */
    kind: 'translate' | 'template' | 'summarize';
};
/** One prior turn of a continued conversation. */
export interface AskJobHistoryTurn {
    role: 'user' | 'assistant';
    content: string;
}
/** Everything the host needs to run (and later re-run) the generation. */
export interface AskJobRequest {
    provider: string;
    model: string;
    mode: AskMode;
    text: string;
    targetLang?: 'zh' | 'en';
    question?: string;
    scope?: ReaderScope;
    template?: ReaderTemplateKey;
    reasoningEffort?: string;
    history?: AskJobHistoryTurn[];
}
/**
 * A progress note raised mid-stream: a transient upstream failure the service is
 * retrying, or an empty completion it is re-asking.
 */
export interface AskJobNote {
    kind: 'retry' | 'empty';
    attempt: number;
    total: number;
    reason: string;
}
/** Lifecycle of one run. */
export type AskJobStatus = 'running' | 'done' | 'error' | 'stopped';
/** The host-owned state of one generation. */
export interface AskJob {
    id: string;
    /** Workspace cwd the run belongs to. */
    cwd: string;
    /** Document (library-relative) it was asked about. */
    pdf: string;
    owner: AskJobOwner;
    request: AskJobRequest;
    status: AskJobStatus;
    /** Accumulated output (the answer) so far — the result once settled. */
    text: string;
    /**
     * Accumulated *thinking* text so far (reasoning models only).
     *
     * Why this is tracked at all: a reasoning model streams its chain of thought
     * on a separate channel (`reasoning-delta`) and emits no `text-delta` until
     * thinking is over. On a full-text question through the campus gateway that
     * silent stretch measured **79 seconds to the first visible character**
     * (probe, 2026-10-26: first chunk at 2.0s, but it was reasoning; 151s total).
     * The sidebar only knew "已经等了 N 秒", and stopping during that window left
     * a bubble that said nothing at all — users read it as "the model produced no
     * answer". Keeping the thinking text lets the panel show live progress (and,
     * when expanded, what the model is actually thinking).
     *
     * Kept apart from `text` on purpose: it is never the answer, must never be
     * copied as one, and must not be replayed as conversation history.
     */
    reasoning: string;
    /** Newest progress note (null when none was raised). */
    note: AskJobNote | null;
    error: string | null;
    startedAt: number;
    updatedAt: number;
    /** Monotonic frame counter (a subscriber can order what it receives). */
    seq: number;
}
/** The part of a job the panel needs to re-attach and to re-run it. */
export interface AskJobSummary {
    id: string;
    cwd: string;
    pdf: string;
    owner: AskJobOwner;
    request: AskJobRequest;
    status: AskJobStatus;
    text: string;
    reasoning: string;
    error: string | null;
    startedAt: number;
    updatedAt: number;
}
/** Project one job for the wire (drops host-only bookkeeping). */
export declare function askJobSummary(job: AskJob): AskJobSummary;
/** Frames a subscriber receives. */
export type AskJobEvent = 
/** The accumulated output at attach time (one frame instead of a delta log). */
{
    kind: 'text';
    seq: number;
    text: string;
    reasoning?: string;
} | {
    kind: 'delta';
    seq: number;
    text: string;
}
/** Streamed chain-of-thought (reasoning models): progress, never the answer. */
 | {
    kind: 'reasoning';
    seq: number;
    text: string;
} | {
    kind: 'note';
    seq: number;
    note: AskJobNote;
} | {
    kind: 'done';
    seq: number;
} | {
    kind: 'error';
    seq: number;
    message: string;
} | {
    kind: 'stopped';
    seq: number;
};
/** Terminal states — a subscriber of such a job syncs and then stops. */
export declare function isAskJobTerminal(status: AskJobStatus): boolean;
/** How many settled jobs stay parked on disk / in memory. */
export declare const ASK_JOB_LIMIT = 30;
/** A fresh job id (no crypto dependency; the host keys jobs per process). */
export declare function newAskJobId(now: number, rand?: () => number): string;
/**
 * The slot a run occupies.
 *
 * At most one run per slot: a second run in the same slot replaces the first
 * (the panel shows one answer per slot, so two concurrent runs there would burn
 * quota to overwrite each other), while different slots stay independent.
 *
 * An ask slot is the *thread*, not the answer turn: the turn id is per-round
 * bookkeeping (which turn the deltas land in), while "what this conversation is
 * doing right now" is a property of the conversation.
 */
export declare function askOwnerKey(owner: AskJobOwner): string;
/** Whether two runs occupy the same slot. */
export declare function sameAskSlot(left: AskJobOwner, right: AskJobOwner): boolean;
/** Build one running job. */
export declare function createAskJob(init: {
    id: string;
    cwd: string;
    pdf: string;
    owner: AskJobOwner;
    request: AskJobRequest;
}, now: number): AskJob;
/** Append streamed output. */
export declare function appendAskText(job: AskJob, delta: string, now: number): AskJob;
/**
 * Append streamed chain-of-thought.
 *
 * Capped at `ASK_REASONING_CAP` characters (keeping the **tail**, where the
 * model's current line of thought is): a long full-text question can think for
 * thousands of characters, and this string is mirrored to disk on every settled
 * frame and shipped whole to a re-attaching panel. The tail is what the panel
 * shows while it is still growing.
 */
export declare function appendAskReasoning(job: AskJob, delta: string, now: number): AskJob;
/**
 * How much thinking text one job keeps.
 *
 * 12k characters is far more than the panel ever renders at once (it shows a
 * collapsed preview), while staying small enough that mirroring a settled job
 * to disk stays cheap.
 */
export declare const ASK_REASONING_CAP = 12000;
/** Record a progress note (the panel shows retries instead of a dead spinner). */
export declare function applyAskNote(job: AskJob, note: AskJobNote, now: number): AskJob;
/** Move a job to its terminal state. */
export declare function settleAskJob(job: AskJob, outcome: {
    status: 'done' | 'error' | 'stopped';
    message?: string;
}, now: number): AskJob;
/**
 * Demote a job that was still running when the host went away.
 *
 * `dsh web` being restarted kills every in-flight generation, so a persisted
 * `running` would leave a panel waiting on a stream that will never come.
 */
export declare function askJobForStorage(job: AskJob): AskJob;
/**
 * Upgrade a job read back from disk so every field the panel reads exists.
 *
 * Older stores predate `reasoning` (and any future field): a missing string
 * would reach the sidebar as `undefined` and render as the literal "undefined"
 * in the thinking preview. Defaulting here keeps every reader tolerant of an
 * old file instead of forcing a migration.
 */
export declare function parseAskJob(entry: unknown): AskJob | null;
/**
 * Keep every running job plus the newest settled ones.
 *
 * A running job is never dropped: it is the only handle a re-opened panel has on
 * work that is still burning quota.
 */
export declare function capAskJobs(jobs: readonly AskJob[], limit?: number): AskJob[];
/**
 * The newest run of one slot, which is what a re-opened panel re-attaches to and
 * what its regenerate button re-runs.
 */
export declare function latestAskJobFor(jobs: readonly AskJob[], owner: AskJobOwner): AskJob | null;
/** The runs of one document, newest first (what the panel resumes from). */
export declare function askJobsForDocument(jobs: readonly AskJob[], pdf: string): AskJob[];
//# sourceMappingURL=ask-jobs.d.ts.map