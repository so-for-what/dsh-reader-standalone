/**
 * recommend-runner: the piece that makes a “find papers” search survive its
 * panel.
 *
 * Background: the panel used to own the search. It opened the SSE stream, and
 * closing it (Esc, opening another reader view, reloading the page) aborted the
 * stream — and the host used to tie the run's AbortSignal to that connection, so
 * the search died with the panel and the candidates it had already found were
 * gone.
 *
 * The host now runs the search as a job (see `src/host/recommend-jobs.ts`). This
 * module is the client half of that deal:
 *
 * - it is a **module-level singleton**, so unmounting the panel never interrupts
 *   an in-flight subscription (a component-scoped effect would be torn down with
 *   the component — the exact failure being fixed);
 * - it **files results into the parked-session store** through a sink: while the
 *   panel is open the sink updates React state, and while it is closed the sink
 *   writes `localStorage` directly, so a re-opened panel is already up to date;
 * - it can **re-attach** to a job it never saw start (`resume`), which is what
 *   makes a page reload recoverable: the host replays the log from the beginning.
 * @module dsh-reader/client/recommend-runner
 */

import type { DownloadAfter, RecommendConfig, RecommendPick, RecommendPickResult, RecommendRoundResult } from '../core/types.ts'
import type { RecommendJobEvent } from '../core/recommend-jobs.ts'
import { ReaderApi } from './api.ts'
import { patchStoredSession } from './recommend-store.ts'
import type { RecommendSession, RecommendSessionResult } from './recommend-sessions.ts'

/** A change to apply to one parked session (value or a function of its latest state). */
export type RecommendSessionPatch =
  | Partial<RecommendSession>
  | ((current: RecommendSession) => Partial<RecommendSession>)

/** Where one run files its events (React state when open, disk when closed). */
export interface RecommendRunnerSink {
  /** Merge a change into one parked session. */
  patch(sessionId: string, patch: RecommendSessionPatch): void
}

/**
 * What the UI renders from: which sessions are running right now, and the last
 * progress line of each.
 *
 * Keyed by session on purpose. The panel used to hold a single `runningId`, so
 * starting a second session's search made the first one look stopped (its stop
 * button and progress line vanished) even though its host job kept running —
 * users read that as “only one search can run at a time”. One entry per session
 * makes concurrent runs visible for what they are.
 */
export interface RecommendRunnerSnapshot {
  /** sessionId → newest progress message ('' = running, nothing reported yet). */
  running: Record<string, string>
  /**
   * `downloadKey(sessionId, candidateId)` → true while its PDF is being fetched.
   *
   * Keyed by BOTH the session and the candidate: a session can have several
   * downloads in flight and each card owns its own state, but candidate ids are
   * arXiv ids shared across sessions (two sessions can surface the same paper),
   * so omitting the session made one session's download grey out — and be
   * stoppable from — the other session's identical card.
   */
  downloading: Record<string, true>
  /** How many searches are being followed (toolbar badge). */
  count: number
}

/** The composite key one in-flight download is tracked under. */
export function downloadKey(sessionId: string, candidateId: string): string {
  return `${sessionId}\u0000${candidateId}`
}

/** One download batch the runner is following right now. */
interface DownloadRun {
  /** '' until the host answers with the job id (the batch is already shown). */
  jobId: string
  sessionId: string
  controller: AbortController
  /** Candidate ids whose outcome has not arrived yet. */
  pending: Set<string>
}

/** One search the runner is following right now. */
interface ActiveRun {
  jobId: string
  sessionId: string
  /** Detaches the *subscription* only; the host run keeps going. */
  controller: AbortController
  /** Highest sequence number seen (what a re-attach replays from). */
  lastSeq: number
}

/** What `start` needs: the HTTP payload plus the session that owns the run. */
export interface RecommendRunRequest {
  cwd: string
  sessionId: string
  config: RecommendConfig
  provider: string
  model: string
  reasoningEffort?: string
}

/**
 * Turn one host round result into the session's stored shape.
 *
 * Lives here (not in the panel) because the runner is what applies it, and a
 * background run must produce exactly the same session record as a foreground
 * one.
 */
export function toSessionResult(result: RecommendRoundResult): RecommendSessionResult {
  return {
    candidates: result.candidates,
    phrases: result.phrases,
    scanned: result.scanned,
    dropped: result.droppedLowScore,
    failed: result.failedSources,
    ...(result.unscored !== undefined && result.unscored > 0 ? { unscored: result.unscored } : {}),
    rounds: result.rounds,
    ...(result.pooled !== undefined ? { pooled: result.pooled } : {}),
    ...(result.titlePicked !== undefined ? { titlePicked: result.titlePicked } : {}),
  }
}

class RecommendRunner {
  private sink: RecommendRunnerSink | null = null
  /** Live subscriptions by session id (one run per parked session). */
  private readonly runs = new Map<string, ActiveRun>()
  /** Latest progress line per session, so a re-opened panel shows it again. */
  private readonly messages = new Map<string, string>()
  /** Download batches by local run id (several may be in flight at once). */
  private readonly downloads = new Map<string, DownloadRun>()
  private downloadSeq = 0
  private readonly listeners = new Set<() => void>()
  private readonly api = new ReaderApi()
  /** Cached so `useSyncExternalStore` sees a stable reference between changes. */
  private snapshot: RecommendRunnerSnapshot = { running: {}, downloading: {}, count: 0 }

  /**
   * Subscribe to “is anything running” changes (for `useSyncExternalStore`).
   * The reader's toolbar uses it to keep a background search visible after its
   * panel is closed — silently spending model quota is exactly what a user must
   * be able to see.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** The current running set (stable reference; rebuilt only on real changes). */
  getSnapshot = (): RecommendRunnerSnapshot => this.snapshot

  /** Rebuild the cached snapshot and wake every subscriber. */
  private publish(): void {
    const running: Record<string, string> = {}
    for (const sessionId of this.runs.keys()) running[sessionId] = this.messages.get(sessionId) ?? ''
    const downloading: Record<string, true> = {}
    for (const run of this.downloads.values()) {
      for (const id of run.pending) downloading[downloadKey(run.sessionId, id)] = true
    }
    this.snapshot = { running, downloading, count: this.runs.size }
    for (const listener of [...this.listeners]) listener()
  }

  /** The panel registers here while it is mounted (null on unmount). */
  setSink(sink: RecommendRunnerSink | null): void {
    this.sink = sink
  }

  /** Whether a search of this session is being followed right now. */
  isRunning(sessionId: string): boolean {
    return this.runs.has(sessionId)
  }

  /**
   * Drop every subscription without touching the runs.
   *
   * This is what a page reload does implicitly (the whole JS context goes away),
   * so tests use it to reproduce exactly that. The host jobs keep going — that
   * is the point — and a later `resume` picks them up again.
   */
  detachAll(): void {
    for (const run of this.runs.values()) run.controller.abort()
    for (const run of this.downloads.values()) run.controller.abort()
    this.runs.clear()
    this.downloads.clear()
    this.messages.clear()
    this.sink = null
    this.publish()
  }

  /**
   * Launch one search in the background and follow it.
   *
   * Resolves as soon as the job id is known; the following happens on its own,
   * filing every later event into the session store whether or not the panel
   * still exists.
   */
  async start(request: RecommendRunRequest): Promise<void> {
    this.detach(request.sessionId)
    // Register the run BEFORE the request goes out: the panel has to show
    // “working / stop” the instant the button is pressed, and several sessions
    // must be able to be in that state at the same time.
    const controller = new AbortController()
    const pending: ActiveRun = { jobId: '', sessionId: request.sessionId, controller, lastSeq: 0 }
    this.runs.set(request.sessionId, pending)
    this.messages.delete(request.sessionId)
    this.publish()
    const started = await this.api.startRecommendJob({
      cwd: request.cwd,
      sessionId: request.sessionId,
      config: request.config,
      provider: request.provider,
      model: request.model,
      ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
    })
    if (!started.ok) {
      if (this.runs.get(request.sessionId) === pending) {
        this.runs.delete(request.sessionId)
        this.publish()
      }
      this.file(request.sessionId, { phase: 'error', error: started.error.message })
      return
    }
    // Stopped while the start request was in flight: the job exists now, so it
    // must be stopped too (otherwise it would search with nobody watching).
    if (this.runs.get(request.sessionId) !== pending) {
      void this.api.stopRecommendJob(started.value.job.id)
      return
    }
    void this.follow(started.value.job.id, request.sessionId, 0)
  }

  /** Stop the session's run (host side) and drop the local subscription. */
  stop(sessionId: string): void {
    const run = this.runs.get(sessionId)
    if (run === undefined) return
    this.runs.delete(sessionId)
    this.messages.delete(sessionId)
    run.controller.abort()
    // '' = the job id has not come back yet; `start` stops it on arrival.
    if (run.jobId !== '') void this.api.stopRecommendJob(run.jobId)
    this.file(sessionId, { phase: 'stopped', error: null })
    this.publish()
  }

  /**
   * Launch one download batch in the background and follow it.
   *
   * Several batches (and single papers) may run at once, in the same session:
   * each batch carries its own pending set, so every card shows its own state.
   * The batch is registered BEFORE the request goes out so the card flips to
   * “downloading” the instant the button is pressed.
   */
  async startDownload(request: { cwd: string; sessionId: string; picks: readonly RecommendPick[]; after?: DownloadAfter }): Promise<void> {
    if (request.picks.length === 0) return
    const runId = `dl${this.downloadSeq}`
    this.downloadSeq += 1
    const run: DownloadRun = {
      jobId: '',
      sessionId: request.sessionId,
      controller: new AbortController(),
      pending: new Set(request.picks.map((pick) => pick.id)),
    }
    this.downloads.set(runId, run)
    this.publish()
    const started = await this.api.startRecommendDownload({
      cwd: request.cwd,
      sessionId: request.sessionId,
      papers: request.picks,
      ...(request.after !== undefined ? { after: request.after } : {}),
    })
    if (!started.ok) {
      this.downloads.delete(runId)
      this.publish()
      this.file(request.sessionId, { error: started.error.message })
      return
    }
    if (this.downloads.get(runId) !== run) {
      // Cancelled while the start request was in flight.
      void this.api.stopRecommendJob(started.value.job.id)
      return
    }
    run.jobId = started.value.job.id
    void this.followDownload(runId, run, started.value.job.id, 0)
  }

  /** Follow one download batch until it finishes (or we are torn down). */
  private async followDownload(runId: string, run: DownloadRun, jobId: string, from: number): Promise<void> {
    try {
      for await (const event of this.api.streamRecommendJob(jobId, from, run.controller.signal)) {
        if (this.downloads.get(runId) !== run) return
        this.applyDownload(run, event)
        if (event.kind !== 'progress' && event.kind !== 'item') return
      }
    } catch (error) {
      if (!run.controller.signal.aborted && this.downloads.get(runId) === run) {
        this.file(run.sessionId, { error: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (this.downloads.get(runId) === run) {
        // Anything still pending never reported: drop the spinner rather than
        // leaving cards stuck on “downloading” forever.
        run.pending.clear()
        this.downloads.delete(runId)
        this.publish()
      }
    }
  }

  /** Map one download event onto the parked session. */
  private applyDownload(run: DownloadRun, event: RecommendJobEvent): void {
    if (event.kind === 'item') {
      run.pending.delete(event.item.id)
      this.publish()
      this.file(run.sessionId, (current) => ({
        statuses: { ...current.statuses, [event.item.id]: event.item },
      }))
      return
    }
    if (event.kind === 'error') {
      this.file(run.sessionId, { error: event.message })
      return
    }
    if (event.kind === 'done' || event.kind === 'stopped') {
      run.pending.clear()
      this.publish()
    }
  }

  /**
   * Stop the download batch a candidate belongs to (no-op when it is not being
   * downloaded). The transfer already in flight is aborted too, so stopping
   * really stops rather than just going quiet.
   *
   * Scoped by session: candidate ids are shared across sessions (the same arXiv
   * paper can appear in two searches), so without it one session's stop button
   * could cancel the other session's batch.
   */
  stopDownload(sessionId: string, candidateId: string): void {
    for (const [runId, run] of this.downloads) {
      if (run.sessionId !== sessionId || !run.pending.has(candidateId)) continue
      this.downloads.delete(runId)
      run.pending.clear()
      run.controller.abort()
      // '' = the job id has not come back yet; `startDownload` stops it then.
      if (run.jobId !== '') void this.api.stopRecommendJob(run.jobId)
      this.publish()
      return
    }
  }

  /**
   * Forget one session entirely: drop its subscriptions AND stop its host runs.
   *
   * `stop()`/`stopDownload()` are per-run “the user wants this to end”; this is
   * “the session no longer exists” (the panel deleted it). Without it a deleted
   * session kept a job burning model quota with nothing on screen to stop it,
   * and the toolbar badge counted a search the user could no longer reach.
   */
  abandon(sessionId: string): void {
    const run = this.runs.get(sessionId)
    if (run !== undefined) {
      this.runs.delete(sessionId)
      this.messages.delete(sessionId)
      run.controller.abort()
      if (run.jobId !== '') void this.api.stopRecommendJob(run.jobId)
    }
    for (const [runId, download] of [...this.downloads]) {
      if (download.sessionId !== sessionId) continue
      this.downloads.delete(runId)
      download.pending.clear()
      download.controller.abort()
      if (download.jobId !== '') void this.api.stopRecommendJob(download.jobId)
    }
    this.publish()
  }

  /**
   * Re-attach to whatever the host is still running for this workspace.
   *
   * Called when the panel opens: after a reload (or after the panel was closed
   * long enough for its memory to be gone) this is the only way back to a run
   * that is still burning real model quota in the background.
   */
  async resume(cwd: string, sessions: readonly RecommendSession[]): Promise<void> {
    if (cwd === '' || sessions.length === 0) return
    const listed = await this.api.listRecommendJobs(cwd)
    if (!listed.ok) return
    const byId = new Map(sessions.map((session) => [session.id, session]))
    // Newest first: one session may have several parked SEARCH jobs (re-runs),
    // and only the latest one describes where the session actually stands.
    // Download batches are counted separately: a session legitimately has
    // several of them, so consuming the session here would hide the rest.
    const seenSearch = new Set<string>()
    for (const job of listed.value.jobs) {
      const session = byId.get(job.sessionId)
      if (session === undefined) continue
      if (job.kind === 'download') {
        // Download batches are per-session and may be several; each is judged on
        // its own (a finished batch whose outcomes the session no longer has —
        // the classic after-a-reload case — is replayed, a fully-filed one is
        // skipped).
        const missing = job.status === 'running' || job.itemIds.some((id) => session.statuses[id] === undefined)
        if (!missing) continue
        if (this.hasDownload(job.id)) continue
        const runId = `dl${this.downloadSeq}`
        this.downloadSeq += 1
        const run: DownloadRun = {
          jobId: job.id,
          sessionId: session.id,
          controller: new AbortController(),
          // `itemIds` lists what has ALREADY produced an outcome, so it must not
          // seed `pending` (which means “outcome not here yet”): doing that lit
          // up finished papers as “downloading” on reopen while the papers still
          // in flight showed nothing at all. Start empty and let the replayed
          // `item` events fill the session; `pendingIds` (below) covers the rest.
          pending: new Set(job.status === 'running' ? job.pendingIds : []),
        }
        this.downloads.set(runId, run)
        this.publish()
        void this.followDownload(runId, run, job.id, 0)
        continue
      }
      if (seenSearch.has(session.id)) continue
      seenSearch.add(session.id)
      // Never overwrite a subscription the panel itself just started: `start()`
      // registers a placeholder run before the host answers, and if `resume`
      // (still in flight from mount) replaced that entry, `start` would read the
      // replacement as “the user stopped it” and kill the brand-new host job.
      if (this.runs.has(session.id)) continue
      const worthAttaching = job.status === 'running'
        || (job.hasResult && session.result === null)
        || (job.status === 'error' && session.phase !== 'error')
      if (!worthAttaching) continue
      if (job.progress !== null && job.progress.message !== '') this.messages.set(session.id, job.progress.message)
      void this.follow(job.id, session.id, 0)
    }
  }

  /** Whether a download batch is already being followed (no double subscribe). */
  private hasDownload(jobId: string): boolean {
    for (const run of this.downloads.values()) {
      if (run.jobId === jobId) return true
    }
    return false
  }

  /** Follow one job until it reaches a terminal event (or we detach). */
  private async follow(jobId: string, sessionId: string, from: number): Promise<void> {
    const controller = new AbortController()
    const run: ActiveRun = { jobId, sessionId, controller, lastSeq: from }
    this.runs.set(sessionId, run)
    this.publish()
    try {
      for await (const event of this.api.streamRecommendJob(jobId, from, controller.signal)) {
        run.lastSeq = event.seq
        if (this.runs.get(sessionId) !== run) return
        this.apply(sessionId, event)
        if (event.kind !== 'progress') return
      }
      // The stream ended without a terminal event: the job was evicted, or the
      // host restarted under us. Say so instead of leaving a spinner forever.
      if (!controller.signal.aborted && this.runs.get(sessionId) === run) {
        this.file(sessionId, { phase: 'error', error: 'background search stream ended' })
      }
    } catch (error) {
      if (!controller.signal.aborted && this.runs.get(sessionId) === run) {
        this.file(sessionId, { phase: 'error', error: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (this.runs.get(sessionId) === run) {
        this.runs.delete(sessionId)
        this.publish()
      }
    }
  }

  /** Drop a local subscription without touching the host-side run. */
  private detach(sessionId: string): void {
    const run = this.runs.get(sessionId)
    if (run === undefined) return
    this.runs.delete(sessionId)
    run.controller.abort()
    this.publish()
  }

  /** Map one job event onto the parked session. */
  private apply(sessionId: string, event: RecommendJobEvent): void {
    if (event.kind === 'progress') {
      this.messages.set(sessionId, event.progress.message)
      // The panel renders progress from the snapshot, so a progress line has to
      // republish too — otherwise only the first message of a phase is shown.
      this.publish()
      return
    }
    if (event.kind === 'result') {
      this.messages.delete(sessionId)
      this.file(sessionId, { phase: 'done', error: null, result: toSessionResult(event.result) })
      return
    }
    if (event.kind === 'error') {
      this.messages.delete(sessionId)
      this.file(sessionId, { phase: 'error', error: event.message })
      return
    }
    if (event.kind === 'stopped') {
      this.messages.delete(sessionId)
      this.file(sessionId, { phase: 'stopped', error: null })
    }
  }

  /**
   * File one change into the store. With the panel mounted the sink owns both
   * React state and the persisted blob; with the panel gone this writes the blob
   * directly, which is what keeps a closed panel's run from losing its result.
   */
  private file(sessionId: string, changes: RecommendSessionPatch): void {
    if (this.sink !== null) {
      this.sink.patch(sessionId, changes)
      return
    }
    patchStoredSession(sessionId, changes)
  }
}

/** The one runner (module-level on purpose: it must outlive the panel). */
export const recommendRunner = new RecommendRunner()
