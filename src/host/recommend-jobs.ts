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

import fs from 'node:fs/promises'
import path from 'node:path'
import type { DownloadAfter, RecommendConfig, RecommendPick, RecommendPickResult } from '../core/types.ts'
import {
  appendJobEvent,
  capJobs,
  createRecommendJob,
  newJobId,
  parseJobsFile,
  serializeJobs,
  settleJob,
  summarizeJob,
  type RecommendJob,
  type RecommendJobEvent,
  type RecommendJobEventInput,
  type RecommendJobSummary,
} from '../core/recommend-jobs.ts'
import type { RecommendService } from './recommend.ts'
import { defaultReaderStorageDir } from './storage-dir.ts'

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
export const DOWNLOAD_CONCURRENCY = 2

/**
 * Run `task` over `items` with at most `limit` in flight (the same shape as the
 * recommender's own pool helper, kept local because this module must not reach
 * into that one's internals).
 */
async function mapPool<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      await task(items[index]!)
    }
  })
  await Promise.all(workers)
}

/** Everything one background search needs (the route has already validated it). */
export interface RecommendJobStartInput {
  cwd: string
  /** The panel session that owns this run (lets a re-opened panel re-attach). */
  sessionId: string
  config: RecommendConfig
  provider: string
  model: string
  reasoningEffort?: string
}

/** Everything one background download batch needs. */
export interface RecommendDownloadStartInput {
  cwd: string
  /** The panel session that owns the batch (lets a re-opened panel re-attach). */
  sessionId: string
  picks: readonly RecommendPick[]
  /**
   * Optional conveniences to apply to each file the moment it lands (mark it
   * “to read”, move it into `正式/`). The batch still succeeds if they fail.
   */
  after?: DownloadAfter
}

/**
 * What the surrounding services know about a paper a download just wrote.
 *
 * The file operation can only see a filename; the recommender knows the real
 * title and where it came from, and that is what the library index should say.
 */
export interface RecommendJobMeta {
  /** The candidate's title, as surfaced by the source. */
  title?: string
  /** The source the candidate came from (arXiv / Hugging Face Daily / …). */
  source?: string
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
  onLanded?: (cwd: string, rel: string, meta: RecommendJobMeta) => Promise<void>
  /**
   * Called once per landed paper, BEFORE its outcome is reported.
   * @returns the new library-relative path when the file moved, else null.
   */
  onSaved?: (cwd: string, rel: string, after: DownloadAfter, meta: RecommendJobMeta) => Promise<string | null>
}

/** Result of `start`: a job id to follow, or why the run could not be launched. */
export type RecommendJobStartResult = { ok: true; job: RecommendJobSummary } | { ok: false; message: string }

/** One subscriber: called for every event with `seq > from`. */
export type RecommendJobListener = (event: RecommendJobEvent) => void

/** Unsubscribe handle returned by `subscribe`. */
export type RecommendJobUnsubscribe = () => void

export class RecommendJobService {
  private readonly jobs = new Map<string, RecommendJob>()
  private readonly listeners = new Map<string, Set<RecommendJobListener>>()
  private readonly aborts = new Map<string, AbortController>()
  private loaded = false
  /** Serializes disk writes so two finishing jobs never interleave a save. */
  private writeChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly recommend: RecommendService,
    private readonly storageDir?: string,
    /**
     * Called once per run when it reaches a terminal state, after subscribers
     * have seen the closing event. Deliberately a plain callback rather than a
     * cordis dependency: this service must not know whether any notification
     * plugin is composed, and a throwing observer must not disturb a run.
     */
    private readonly onSettled?: (job: RecommendJob) => void,
    /**
     * Post-download conveniences (optional). Kept as callbacks so this registry
     * has no dependency on the library services, and so a failing hook cannot
     * fail a run.
     */
    private readonly hooks?: RecommendJobHooks,
  ) {}

  /** Path of the mirror (test-injectable, like the other reader stores). */
  private jobsPath(): string {
    return path.join(this.storageDir ?? defaultReaderStorageDir(), 'recommend-jobs.json')
  }

  /** Read the mirror once per process (cheap; a missing file is normal). */
  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await fs.readFile(this.jobsPath(), 'utf8')
      for (const job of parseJobsFile(raw)) {
        if (!this.jobs.has(job.id)) this.jobs.set(job.id, job)
      }
    } catch {
      // First run / unreadable mirror: nothing to restore.
    }
  }

  /** Mirror the parked jobs. Best-effort — a failure must never fail a run. */
  private async persist(): Promise<void> {
    const snapshot = serializeJobs(capJobs([...this.jobs.values()]))
    this.writeChain = this.writeChain.then(async () => {
      const file = this.jobsPath()
      try {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, snapshot, 'utf8')
      } catch {
        // best-effort
      }
    })
    await this.writeChain
  }

  /**
   * Launch one SEARCH in the background.
   *
   * Starting a second search for the same panel session stops the first: two
   * live searches for one session would silently double the model spend and race
   * to write their results into the same parked session.
   */
  async startSearch(input: RecommendJobStartInput): Promise<RecommendJobStartResult> {
    await this.load()
    if (input.sessionId !== '') {
      for (const job of this.jobs.values()) {
        if (job.cwd === input.cwd && job.sessionId === input.sessionId && job.status === 'running') this.stop(job.id)
      }
    }
    const now = Date.now()
    const job = createRecommendJob({
      id: newJobId(now),
      cwd: input.cwd,
      sessionId: input.sessionId,
      query: input.config.query,
    }, now)
    this.jobs.set(job.id, job)
    const abort = new AbortController()
    this.aborts.set(job.id, abort)
    // Deliberately not awaited: the route answers with the job id right away,
    // and the run keeps going with no client attached.
    void this.run(job, abort, input)
    this.evict()
    await this.persist()
    return { ok: true, job: summarizeJob(job) }
  }

  /**
   * Enforce the parked-job cap in memory as well as on disk. Without it a long
   * session of re-runs would keep every job (and its candidate list) alive in
   * the host process; running jobs are never evicted (someone is watching them).
   */
  private evict(): void {
    const kept = capJobs([...this.jobs.values()])
    if (kept.length === this.jobs.size) return
    const keep = new Set(kept.map((job) => job.id))
    for (const id of [...this.jobs.keys()]) {
      if (!keep.has(id)) {
        this.jobs.delete(id)
        this.listeners.delete(id)
      }
    }
  }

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
  async startDownload(input: RecommendDownloadStartInput): Promise<RecommendJobStartResult> {
    await this.load()
    const now = Date.now()
    const job = createRecommendJob({
      id: newJobId(now),
      kind: 'download',
      cwd: input.cwd,
      sessionId: input.sessionId,
      query: input.picks[0]?.title ?? '',
      // Remembered so a re-opened panel can tell which papers are still in
      // flight (`pendingIds` = picks minus delivered items) instead of guessing
      // from the delivered ones.
      pickIds: input.picks.map((pick) => pick.id),
    }, now)
    this.jobs.set(job.id, job)
    const abort = new AbortController()
    this.aborts.set(job.id, abort)
    void this.runDownload(job, abort, input)
    this.evict()
    await this.persist()
    return { ok: true, job: summarizeJob(job) }
  }

  /** Drive one download batch to its terminal event (never throws). */
  private async runDownload(job: RecommendJob, abort: AbortController, input: RecommendDownloadStartInput): Promise<void> {
    const total = input.picks.length
    let settled = 0
    try {
      await mapPool([...input.picks], DOWNLOAD_CONCURRENCY, async (pick) => {
        if (abort.signal.aborted) return
        const landed = await this.recommend.downloadOne(job.cwd, pick, abort.signal).catch((error: unknown) => ({
          id: pick.id,
          downloadedPath: null,
          skippedReason: error instanceof Error ? error.message : String(error),
        }))
        const meta: RecommendJobMeta = { title: pick.title, source: pick.source }
        // The landing is recorded first: a post-download step may move the file
        // out of tmp/ straight away, and the staging list must still be able to
        // say what was downloaded.
        await this.applyLanded(job.cwd, landed, meta)
        // Post-download conveniences run BEFORE the outcome is reported, so the
        // card shows the path the file actually has now (promotion moves it).
        const item = await this.applyAfter(job.cwd, landed, input.after, meta)
        settled += 1
        if (abort.signal.aborted) return
        this.emit(job.id, { kind: 'item', item })
        this.emit(job.id, {
          kind: 'progress',
          progress: { stage: 'download', message: `已处理 ${settled}/${total} 篇`, done: settled, total },
        })
      })
      this.emit(job.id, abort.signal.aborted ? { kind: 'stopped' } : { kind: 'done' })
    } catch (error) {
      this.emit(job.id, abort.signal.aborted
        ? { kind: 'stopped' }
        : { kind: 'error', message: error instanceof Error ? error.message : String(error) })
    } finally {
      this.aborts.delete(job.id)
      this.listeners.delete(job.id)
      await this.persist()
    }
  }

  /**
   * Tell the observers that one paper landed, before anything moves it.
   *
   * Failures are swallowed for the same reason as `applyAfter`: the file is on
   * disk, and a bookkeeping hook is never worth reporting a failed download.
   */
  private async applyLanded(cwd: string, item: RecommendPickResult, meta: RecommendJobMeta): Promise<void> {
    if (item.downloadedPath === null || this.hooks?.onLanded === undefined) return
    try {
      await this.hooks.onLanded(cwd, item.downloadedPath, meta)
    } catch (error) {
      console.error('[dsh-reader] post-download landing hook failed', error)
    }
  }

  /**
   * Apply one batch's post-download conveniences to a paper that just landed.
   *
   * Returns the (possibly relocated) outcome. Every failure is swallowed on
   * purpose: the file IS on disk, so reporting it as a failed download would be
   * a lie, and “mark as to-read” is never worth that lie.
   */
  private async applyAfter(
    cwd: string,
    item: RecommendPickResult,
    after: DownloadAfter | undefined,
    meta: RecommendJobMeta,
  ): Promise<RecommendPickResult> {
    if (after === undefined || item.downloadedPath === null) return item
    if (after.promote !== true && after.backlog !== true) return item
    if (this.hooks?.onSaved === undefined) return item
    try {
      const moved = await this.hooks.onSaved(cwd, item.downloadedPath, after, meta)
      return moved === null ? item : { ...item, downloadedPath: moved }
    } catch (error) {
      console.error('[dsh-reader] post-download step failed', error)
      return item
    }
  }

  /** Drive one search run to its terminal event (never throws). */
  private async run(job: RecommendJob, abort: AbortController, input: RecommendJobStartInput): Promise<void> {    try {
      const result = await this.recommend.recommend(input.cwd, input.config, {
        provider: input.provider,
        model: input.model,
        signal: abort.signal,
        ...(input.reasoningEffort !== undefined && input.reasoningEffort !== '' ? { reasoningEffort: input.reasoningEffort } : {}),
        onProgress: (frame) => {
          this.emit(job.id, { kind: 'progress', progress: frame })
        },
      })
      this.emit(job.id, abort.signal.aborted ? { kind: 'stopped' } : { kind: 'result', result })
    } catch (error) {
      // An abort surfaces as a thrown error from the innermost fetch; the job's
      // own signal is the authority on whether this was a stop or a failure.
      this.emit(job.id, abort.signal.aborted
        ? { kind: 'stopped' }
        : { kind: 'error', message: error instanceof Error ? error.message : String(error) })
    } finally {
      this.aborts.delete(job.id)
      this.listeners.delete(job.id)
      await this.persist()
    }
  }

  /** Append one event to a job, then hand it to every subscriber. */
  private emit(jobId: string, event: RecommendJobEventInput): void {
    const job = this.jobs.get(jobId)
    if (job === undefined) return
    // `item` is a mid-run result, not an outcome: it appends and keeps going.
    const terminal = event.kind !== 'progress' && event.kind !== 'item'
    const next = terminal
      ? settleJob(job, event, Date.now())
      : appendJobEvent(job, event, Date.now())
    this.jobs.set(jobId, next)
    const entry = next.events[next.events.length - 1]
    if (entry === undefined) return
    for (const listener of [...(this.listeners.get(jobId) ?? [])]) {
      try {
        listener(entry)
      } catch {
        // A broken subscriber (its socket died mid-write) must never take the
        // run down with it — that is the whole point of this service.
      }
    }
    // Announce last: subscribers have seen the ending, and an observer's
    // failure is contained so it can never turn a finished run into a failed one.
    if (terminal) {
      try {
        this.onSettled?.(next)
      } catch (error) {
        console.error('[dsh-reader] recommend-job settlement observer failed', error)
      }
    }
  }

  /**
   * Replay a job's log from `fromSeq` and keep streaming it. Returns null when
   * the job is unknown, else an unsubscribe handle.
   *
   * Replay and registration happen in one synchronous block: the log is only
   * ever appended from the same event loop turn, so no event can slip between
   * "replayed everything older" and "now listening".
   */
  subscribe(jobId: string, fromSeq: number, onEvent: RecommendJobListener): RecommendJobUnsubscribe | null {
    const job = this.jobs.get(jobId)
    if (job === undefined) return null
    for (const event of job.events) {
      if (event.seq > fromSeq) onEvent(event)
    }
    if (job.status !== 'running') return () => {}
    const set = this.listeners.get(jobId) ?? new Set<RecommendJobListener>()
    set.add(onEvent)
    this.listeners.set(jobId, set)
    return () => {
      set.delete(onEvent)
      if (set.size === 0) this.listeners.delete(jobId)
    }
  }

  /** Ask a run to stop (its terminal `stopped` event is emitted by `run`). */
  stop(jobId: string): boolean {
    const abort = this.aborts.get(jobId)
    if (abort === undefined) return false
    abort.abort()
    return true
  }

  /** The jobs of one workspace, newest first (all of them when cwd is omitted). */
  list(cwd?: string): RecommendJobSummary[] {
    return [...this.jobs.values()]
      .filter((job) => cwd === undefined || job.cwd === cwd)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(summarizeJob)
  }

  /** Snapshot of one job (the stream route uses it for its `from` default). */
  get(jobId: string): RecommendJob | null {
    return this.jobs.get(jobId) ?? null
  }
}
