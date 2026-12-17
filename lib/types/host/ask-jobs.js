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
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { appendAskReasoning, appendAskText, applyAskNote, askJobForStorage, askJobSummary, capAskJobs, createAskJob, newAskJobId, parseAskJob, sameAskSlot, settleAskJob, } from "../core/ask-jobs.js";
import { defaultReaderStorageDir } from "./storage-dir.js";
/** The background AI generation registry. */
export class AskJobService {
    llm;
    storageDir;
    hooks;
    jobs = new Map();
    listeners = new Map();
    aborts = new Map();
    /** Serialises persistence so two runs cannot interleave a partial write. */
    writeChain = Promise.resolve();
    constructor(llm, storageDir, hooks = {}) {
        this.llm = llm;
        this.storageDir = storageDir ?? defaultReaderStorageDir();
        this.hooks = hooks;
        void this.load();
    }
    /** The file every job is mirrored to (survives a host restart). */
    file() {
        return path.join(this.storageDir, 'ask-jobs.json');
    }
    /** Read the parked jobs, demoting anything that was still running. */
    async load() {
        try {
            const raw = await fs.readFile(this.file(), 'utf8');
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed.jobs))
                return;
            for (const entry of parsed.jobs) {
                const job = parseAskJob(entry);
                if (job === null)
                    continue;
                this.jobs.set(job.id, askJobForStorage(job));
            }
        }
        catch {
            // No store yet (or an unreadable one): an empty registry is correct.
        }
    }
    /** Mirror the registry to disk (best-effort; a failed write is not fatal). */
    async persist() {
        const kept = capAskJobs([...this.jobs.values()]);
        // Prune in memory on the same rule as disk: settled jobs fall off the end,
        // running ones never do (they are the only handle on work still in flight).
        const keepIds = new Set(kept.map((job) => job.id));
        for (const id of [...this.jobs.keys()])
            if (!keepIds.has(id))
                this.jobs.delete(id);
        const snapshot = kept.map(askJobForStorage);
        this.writeChain = this.writeChain.then(async () => {
            try {
                await fs.mkdir(this.storageDir, { recursive: true });
                const tmp = `${this.file()}.tmp-${process.pid.toString(36)}${Math.floor(Math.random() * 0x10000).toString(36)}`;
                await fs.writeFile(tmp, JSON.stringify({ jobs: snapshot }, null, 2), 'utf8');
                await fs.rename(tmp, this.file());
            }
            catch (error) {
                console.error('[dsh-reader] ask-job persist failed', error);
            }
        });
        await this.writeChain;
    }
    /** Replace one job's stored state and notify its subscribers. */
    update(job, event) {
        this.jobs.set(job.id, job);
        for (const listener of [...(this.listeners.get(job.id) ?? [])]) {
            try {
                listener(event);
            }
            catch (error) {
                console.error('[dsh-reader] ask-job subscriber failed', error);
            }
        }
    }
    /**
     * Start a run (returns at once; the work happens in the background).
     *
     * A run already occupying the same slot is stopped first, so a re-run replaces
     * it instead of racing it.
     */
    async start(input) {
        for (const job of this.jobs.values()) {
            if (job.status === 'running' && sameAskSlot(job.owner, input.owner))
                this.stop(job.id);
        }
        const now = Date.now();
        const job = createAskJob({ id: newAskJobId(now), ...input }, now);
        this.jobs.set(job.id, job);
        this.aborts.set(job.id, new AbortController());
        await this.persist();
        void this.run(job.id);
        return askJobSummary(job);
    }
    /**
     * Drive one job to its terminal state (never throws).
     *
     * Reads the job from the map each step rather than closing over a stale value:
     * `stop` and `update` both replace the stored object.
     */
    async run(jobId) {
        const controller = this.aborts.get(jobId);
        let job = this.jobs.get(jobId);
        if (controller === undefined || job === undefined)
            return;
        try {
            for await (const delta of this.llm.streamAsk(job.request, controller.signal, (note) => {
                const current = this.jobs.get(jobId);
                if (current === undefined || current.status !== 'running')
                    return;
                const next = applyAskNote(current, note, Date.now());
                this.update(next, { kind: 'note', seq: next.seq, note });
            }, (text) => {
                // Chain-of-thought is progress, not output: it is accumulated so the
                // panel can show "thinking…" (and the thinking itself, on demand)
                // during the long silent stretch before the first answer character.
                // It must never be appended to `text`.
                const current = this.jobs.get(jobId);
                if (current === undefined || current.status !== 'running')
                    return;
                const next = appendAskReasoning(current, text, Date.now());
                this.update(next, { kind: 'reasoning', seq: next.seq, text });
            })) {
                const current = this.jobs.get(jobId);
                if (current === undefined || current.status !== 'running')
                    return;
                const next = appendAskText(current, delta, Date.now());
                this.update(next, { kind: 'delta', seq: next.seq, text: delta });
            }
            const current = this.jobs.get(jobId);
            if (current === undefined || current.status !== 'running')
                return;
            job = controller.signal.aborted
                ? settleAskJob(current, { status: 'stopped' }, Date.now())
                : settleAskJob(current, { status: 'done' }, Date.now());
            this.update(job, controller.signal.aborted ? { kind: 'stopped', seq: job.seq } : { kind: 'done', seq: job.seq });
        }
        catch (error) {
            const current = this.jobs.get(jobId);
            if (current !== undefined && current.status === 'running') {
                job = controller.signal.aborted
                    ? settleAskJob(current, { status: 'stopped' }, Date.now())
                    : settleAskJob(current, { status: 'error', message: error instanceof Error ? error.message : String(error) }, Date.now());
                this.update(job, controller.signal.aborted
                    ? { kind: 'stopped', seq: job.seq }
                    : { kind: 'error', seq: job.seq, message: job.error ?? 'generation failed' });
            }
        }
        finally {
            this.aborts.delete(jobId);
            const settled = this.jobs.get(jobId);
            await this.persist();
            if (settled !== undefined && this.hooks.onSettled !== undefined) {
                try {
                    await this.hooks.onSettled(settled);
                }
                catch (error) {
                    console.error('[dsh-reader] ask-job settled hook failed', error);
                }
            }
        }
    }
    /**
     * Watch one run: the accumulated output first, then live frames.
     *
     * The first frame is always the full text so far, so a subscriber that arrives
     * mid-answer (or after it finished) needs no delta log to catch up. Returns
     * `null` for an unknown job (evicted, or the host restarted) so the caller can
     * report that instead of waiting forever.
     */
    subscribe(jobId, listener) {
        const job = this.jobs.get(jobId);
        if (job === undefined)
            return null;
        // Sync snapshot + terminal frame before registering: frames are appended
        // from the same event loop, so nothing can interleave in between.
        listener({ kind: 'text', seq: job.seq, text: job.text, reasoning: job.reasoning });
        if (job.status !== 'running') {
            listener(job.status === 'done'
                ? { kind: 'done', seq: job.seq }
                : job.status === 'stopped'
                    ? { kind: 'stopped', seq: job.seq }
                    : { kind: 'error', seq: job.seq, message: job.error ?? 'generation failed' });
            return () => { };
        }
        const set = this.listeners.get(jobId) ?? new Set();
        set.add(listener);
        this.listeners.set(jobId, set);
        return () => {
            set.delete(listener);
            if (set.size === 0)
                this.listeners.delete(jobId);
        };
    }
    /** One job's current state (null when unknown). */
    get(jobId) {
        return this.jobs.get(jobId) ?? null;
    }
    /** The workspace's runs, newest first (the panel resumes from this). */
    list(cwd) {
        return [...this.jobs.values()]
            .filter((job) => job.cwd === cwd)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map(askJobSummary);
    }
    /** Abort a run. Returns whether anything was still running. */
    stop(jobId) {
        const controller = this.aborts.get(jobId);
        const job = this.jobs.get(jobId);
        if (controller === undefined || job === undefined || job.status !== 'running')
            return false;
        controller.abort();
        return true;
    }
    /**
     * Resolve once every queued store write has landed.
     *
     * For callers that need the disk to be current before acting — tests tearing
     * the store directory down, or a shutdown path that wants the verdicts on
     * disk without waiting on a timer.
     */
    async whenIdle() {
        await this.writeChain;
    }
    /** How many runs are in flight (the toolbar badge). */
    runningCount() {
        let count = 0;
        for (const job of this.jobs.values())
            if (job.status === 'running')
                count += 1;
        return count;
    }
}
