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
/** Project one job for the wire (drops host-only bookkeeping). */
export function askJobSummary(job) {
    return {
        id: job.id,
        cwd: job.cwd,
        pdf: job.pdf,
        owner: job.owner,
        request: job.request,
        status: job.status,
        text: job.text,
        reasoning: job.reasoning,
        error: job.error,
        startedAt: job.startedAt,
        updatedAt: job.updatedAt,
    };
}
/** Terminal states — a subscriber of such a job syncs and then stops. */
export function isAskJobTerminal(status) {
    return status !== 'running';
}
/** How many settled jobs stay parked on disk / in memory. */
export const ASK_JOB_LIMIT = 30;
/** A fresh job id (no crypto dependency; the host keys jobs per process). */
export function newAskJobId(now, rand = Math.random) {
    return `aj${now.toString(36)}${Math.floor(rand() * 0x1000000).toString(36)}`;
}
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
export function askOwnerKey(owner) {
    return owner.tab === 'ask' ? `ask:${owner.threadId}` : `single:${owner.kind}`;
}
/** Whether two runs occupy the same slot. */
export function sameAskSlot(left, right) {
    return askOwnerKey(left) === askOwnerKey(right);
}
/** Build one running job. */
export function createAskJob(init, now) {
    return {
        id: init.id,
        cwd: init.cwd,
        pdf: init.pdf,
        owner: init.owner,
        request: init.request,
        status: 'running',
        text: '',
        reasoning: '',
        note: null,
        error: null,
        startedAt: now,
        updatedAt: now,
        seq: 0,
    };
}
/** Append streamed output. */
export function appendAskText(job, delta, now) {
    if (delta === '')
        return job;
    return { ...job, text: job.text + delta, seq: job.seq + 1, updatedAt: now };
}
/**
 * Append streamed chain-of-thought.
 *
 * Capped at `ASK_REASONING_CAP` characters (keeping the **tail**, where the
 * model's current line of thought is): a long full-text question can think for
 * thousands of characters, and this string is mirrored to disk on every settled
 * frame and shipped whole to a re-attaching panel. The tail is what the panel
 * shows while it is still growing.
 */
export function appendAskReasoning(job, delta, now) {
    if (delta === '')
        return job;
    const grown = job.reasoning + delta;
    const reasoning = grown.length > ASK_REASONING_CAP
        ? grown.slice(grown.length - ASK_REASONING_CAP)
        : grown;
    return { ...job, reasoning, seq: job.seq + 1, updatedAt: now };
}
/**
 * How much thinking text one job keeps.
 *
 * 12k characters is far more than the panel ever renders at once (it shows a
 * collapsed preview), while staying small enough that mirroring a settled job
 * to disk stays cheap.
 */
export const ASK_REASONING_CAP = 12_000;
/** Record a progress note (the panel shows retries instead of a dead spinner). */
export function applyAskNote(job, note, now) {
    return { ...job, note, seq: job.seq + 1, updatedAt: now };
}
/** Move a job to its terminal state. */
export function settleAskJob(job, outcome, now) {
    return {
        ...job,
        status: outcome.status,
        error: outcome.status === 'error' ? outcome.message ?? 'generation failed' : null,
        seq: job.seq + 1,
        updatedAt: now,
    };
}
/**
 * Demote a job that was still running when the host went away.
 *
 * `dsh web` being restarted kills every in-flight generation, so a persisted
 * `running` would leave a panel waiting on a stream that will never come.
 */
export function askJobForStorage(job) {
    if (job.status !== 'running')
        return job;
    return { ...job, status: 'stopped', error: null, updatedAt: job.updatedAt };
}
/**
 * Upgrade a job read back from disk so every field the panel reads exists.
 *
 * Older stores predate `reasoning` (and any future field): a missing string
 * would reach the sidebar as `undefined` and render as the literal "undefined"
 * in the thinking preview. Defaulting here keeps every reader tolerant of an
 * old file instead of forcing a migration.
 */
export function parseAskJob(entry) {
    if (typeof entry !== 'object' || entry === null)
        return null;
    const job = entry;
    if (typeof job.id !== 'string' || job.owner === undefined)
        return null;
    return {
        ...job,
        text: typeof job.text === 'string' ? job.text : '',
        reasoning: typeof job.reasoning === 'string' ? job.reasoning : '',
        note: job.note ?? null,
        error: job.error ?? null,
        seq: typeof job.seq === 'number' ? job.seq : 0,
    };
}
/**
 * Keep every running job plus the newest settled ones.
 *
 * A running job is never dropped: it is the only handle a re-opened panel has on
 * work that is still burning quota.
 */
export function capAskJobs(jobs, limit = ASK_JOB_LIMIT) {
    const running = jobs.filter((job) => job.status === 'running');
    const settled = jobs
        .filter((job) => job.status !== 'running')
        .sort((a, b) => b.updatedAt - a.updatedAt);
    const kept = new Set([...running, ...settled.slice(0, Math.max(0, limit - running.length))].map((job) => job.id));
    return jobs.filter((job) => kept.has(job.id));
}
/**
 * The newest run of one slot, which is what a re-opened panel re-attaches to and
 * what its regenerate button re-runs.
 */
export function latestAskJobFor(jobs, owner) {
    let best = null;
    for (const job of jobs) {
        if (!sameAskSlot(job.owner, owner))
            continue;
        if (best === null || job.updatedAt > best.updatedAt)
            best = job;
    }
    return best;
}
/** The runs of one document, newest first (what the panel resumes from). */
export function askJobsForDocument(jobs, pdf) {
    return jobs.filter((job) => job.pdf === pdf).sort((a, b) => b.updatedAt - a.updatedAt);
}
