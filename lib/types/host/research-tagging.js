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
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { appendTaggingEvent, buildTaggingPrompt, createTaggingJob, parseTaggingResult, settleTaggingJob, taggingJobForStorage, } from "../core/research-tagging.js";
import { readDocumentRels, tagPaper } from "../core/research-map.js";
import { defaultReaderStorageDir } from "./storage-dir.js";
/** Papers per model call (keeps one prompt comfortably inside a context). */
export const TAGGING_BATCH = 6;
/**
 * Batches processed at once. Serial batches mean ~8 round trips for a 45-paper
 * library, and the batches are independent — waiting on them one by one is pure
 * latency (the recommend funnel learned this: serial 476s → concurrent 113s).
 * Kept below the fetcher's 4 because each batch also persists the map, and one
 * writer at a time keeps the map file honest.
 */
export const TAGGING_CONCURRENCY = 2;
/**
 * Tagging-run registry.
 */
export class ResearchTaggingService {
    deps;
    storageDir;
    jobs = new Map();
    listeners = new Map();
    controllers = new Map();
    /** Serialises map writes: concurrent workers share one map object, so two
     *  overlapping writes would duplicate I/O without adding information. */
    writeChain = Promise.resolve();
    seq = 0;
    /**
     * @param deps - model, library, readtime and map collaborators.
     * @param storageDir - where the job log is persisted.
     */
    constructor(deps, storageDir = defaultReaderStorageDir()) {
        this.deps = deps;
        this.storageDir = storageDir;
    }
    jobsPath() {
        return path.join(this.storageDir, 'research-tagging-jobs.json');
    }
    async loadStored() {
        try {
            const raw = await fs.readFile(this.jobsPath(), 'utf8');
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed.jobs))
                return;
            for (const job of parsed.jobs) {
                if (typeof job.id !== 'string')
                    continue;
                // A `running` job from a dead process never finishes; downgrade it.
                this.jobs.set(job.id, taggingJobForStorage(job));
            }
        }
        catch {
            // no history yet
        }
    }
    async saveStored() {
        try {
            await fs.mkdir(this.storageDir, { recursive: true });
            const jobs = [...this.jobs.values()].slice(-20).map(taggingJobForStorage);
            await fs.writeFile(this.jobsPath(), JSON.stringify({ jobs }), 'utf8');
        }
        catch {
            // best-effort: a lost job log never breaks tagging
        }
    }
    /** List this workspace's tagging jobs (most recent last). */
    async list(cwd) {
        if (this.jobs.size === 0)
            await this.loadStored();
        return [...this.jobs.values()].filter((job) => job.cwd === cwd);
    }
    /**
     * Subscribe to a job: replay every recorded event, then stream live ones.
     * @returns an unsubscribe callback.
     */
    subscribe(jobId, fromSeq, listener) {
        const job = this.jobs.get(jobId);
        if (job !== undefined) {
            for (const event of job.events) {
                if (event.seq > fromSeq)
                    listener(event);
            }
        }
        let set = this.listeners.get(jobId);
        if (set === undefined) {
            set = new Set();
            this.listeners.set(jobId, set);
        }
        set.add(listener);
        return () => {
            const current = this.listeners.get(jobId);
            if (current !== undefined)
                current.delete(listener);
        };
    }
    emit(job, event) {
        const stamped = appendTaggingEvent(job, event);
        const set = this.listeners.get(job.id);
        if (set === undefined)
            return;
        for (const listener of set) {
            try {
                listener(stamped);
            }
            catch {
                // A broken view must never break the run.
            }
        }
    }
    /** Stop one running job (the only path that aborts). */
    stop(cwd, jobId) {
        const job = this.jobs.get(jobId);
        if (job === undefined || job.cwd !== cwd || job.status !== 'running')
            return false;
        this.controllers.get(jobId)?.abort();
        return true;
    }
    /**
     * Start a tagging run over every read-but-untagged paper.
     *
     * Returns the job id immediately; the work continues in the background. Model
     * provider/model come from the client so the user picks what spends their
     * quota (same contract as the recommend panel).
     */
    async start(cwd, provider, model) {
        if (this.jobs.size === 0)
            await this.loadStored();
        this.seq += 1;
        const id = `tag-${Date.now().toString(36)}-${this.seq}`;
        const map = await this.deps.researchMap.load(cwd);
        const records = await this.deps.readtime.list(cwd);
        const targets = readDocumentRels(records).filter((rel) => map.papers[rel] === undefined);
        const job = createTaggingJob(id, cwd, targets.length, Date.now());
        // A job with questions but no targets still finishes immediately: the panel
        // shows it rather than silently doing nothing.
        this.jobs.set(id, job);
        const controller = new AbortController();
        this.controllers.set(id, controller);
        void this.run(job, map, targets, provider, model, controller.signal);
        return job;
    }
    /** The background loop (never awaited by the route). */
    async run(job, map, targets, provider, model, signal) {
        try {
            if (targets.length === 0) {
                settleTaggingJob(job, 'done', Date.now());
                await this.saveStored();
                return;
            }
            if (map.questions.length === 0) {
                settleTaggingJob(job, 'failed', Date.now(), 'no research question to tag against — create one first');
                await this.saveStored();
                return;
            }
            let working = map;
            // Build every batch up front, then run them through a small worker pool.
            // Batches are independent; only the map write is serialised (main loop).
            const batches = [];
            for (let offset = 0; offset < targets.length; offset += TAGGING_BATCH) {
                batches.push(targets.slice(offset, offset + TAGGING_BATCH));
            }
            let cursor = 0;
            const worker = async () => {
                while (true) {
                    if (signal.aborted)
                        return;
                    const index = cursor;
                    cursor += 1;
                    if (index >= batches.length)
                        return;
                    const batch = batches[index];
                    const prepared = [];
                    for (const rel of batch) {
                        const target = await this.describe(job.cwd, rel);
                        if (target !== null)
                            prepared.push(target);
                    }
                    if (prepared.length === 0) {
                        // Scanned PDFs / unreadable files: count them as skipped, never as failures.
                        job.done += batch.length;
                        job.skipped += batch.length;
                        this.emit(job, { kind: 'progress', done: job.done, total: job.total, rel: batch[batch.length - 1] ?? '', verdict: null });
                        continue;
                    }
                    const prompt = buildTaggingPrompt(prepared, working);
                    let raw = '';
                    try {
                        raw = await this.deps.llm.completeText({
                            provider,
                            model,
                            system: prompt.system,
                            user: prompt.user,
                            maxTokens: 300 + prepared.length * 120,
                            signal,
                        });
                    }
                    catch {
                        if (signal.aborted)
                            return;
                        // One dead batch must never lose the batches already written, and must
                        // never invent tags either: count it as skipped and move on.
                        job.skipped += prepared.length;
                        job.done += prepared.length;
                        this.emit(job, { kind: 'progress', done: job.done, total: job.total, rel: prepared[0].rel, verdict: null });
                        continue;
                    }
                    const verdicts = parseTaggingResult(raw, prepared, working.questions);
                    const byRel = new Map(verdicts.map((v) => [v.rel, v]));
                    for (const target of prepared) {
                        const verdict = byRel.get(target.rel);
                        job.done += 1;
                        if (verdict === undefined) {
                            job.skipped += 1;
                            this.emit(job, { kind: 'progress', done: job.done, total: job.total, rel: target.rel, verdict: null });
                            continue;
                        }
                        for (const questionId of verdict.questionIds) {
                            tagPaper(working, target.rel, questionId, verdict.stance, 'auto', Date.now());
                        }
                        job.tagged += 1;
                        this.emit(job, { kind: 'progress', done: job.done, total: job.total, rel: target.rel, verdict });
                    }
                    // Persist after each batch: a mid-run failure keeps what it earned.
                    // `working` is mutated in place, so the content is always current; the
                    // chain only prevents two workers from writing the same bytes twice.
                    this.writeChain = this.writeChain.then(() => this.deps.researchMap.save(job.cwd, working));
                    await this.writeChain;
                }
            };
            const workers = [];
            for (let i = 0; i < Math.min(TAGGING_CONCURRENCY, batches.length); i += 1)
                workers.push(worker());
            await Promise.all(workers);
            if (signal.aborted) {
                settleTaggingJob(job, 'stopped', Date.now());
                await this.saveStored();
                return;
            }
            settleTaggingJob(job, 'done', Date.now());
            await this.saveStored();
        }
        catch (error) {
            settleTaggingJob(job, 'failed', Date.now(), error instanceof Error ? error.message : String(error));
            await this.saveStored();
        }
        finally {
            this.controllers.delete(job.id);
        }
    }
    /** Read a paper's title and head-of-document text (best effort). */
    async describe(cwd, rel) {
        const name = (rel.split('/').pop() ?? rel).replace(/\.pdf$/i, '');
        try {
            const extracted = await this.deps.text.extract(cwd, rel, 1, 2);
            if (!extracted.ok)
                return { rel, title: name, abstract: '' };
            const text = extracted.value.text;
            if (text.trim() === '')
                return null; // a scanned PDF with no text layer: skip it
            return { rel, title: name, abstract: text };
        }
        catch {
            return null;
        }
    }
}
