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

import type { RecommendPickResult, RecommendRoundResult } from './types.ts'

/** Lifecycle of one background run. */
export type RecommendJobStatus = 'running' | 'done' | 'error' | 'stopped'

/**
 * What a job is doing. Both kinds share the same log/registry machinery, and
 * both must outlive the browser connection that started them — a download is
 * just as bad to lose as a search (the user picked papers, walked away, and the
 * files silently never landed).
 */
export type RecommendJobKind = 'search' | 'download'

/**
 * A progress frame as the job log stores it. Deliberately looser than the
 * host's `RecommendProgress` union: the union grows (a new funnel stage must not
 * invalidate logs written by the previous build), and the client only ever needs
 * a stage tag plus its human-readable message.
 */
export interface RecommendJobProgress {
  stage: string
  message: string
  round?: number
  completed?: number
  done?: number
  total?: number
}

/** One entry of a job's ordered event log. `seq` is 1-based and gap-free. */
export type RecommendJobEvent =
  | { seq: number; kind: 'progress'; progress: RecommendJobProgress }
  | { seq: number; kind: 'result'; result: RecommendRoundResult }
  | { seq: number; kind: 'item'; item: RecommendPickResult }
  | { seq: number; kind: 'done' }
  | { seq: number; kind: 'stopped' }
  | { seq: number; kind: 'error'; message: string }

/** An event before the log assigns it a sequence number. */
export type RecommendJobEventInput =
  | { kind: 'progress'; progress: RecommendJobProgress }
  | { kind: 'result'; result: RecommendRoundResult }
  | { kind: 'item'; item: RecommendPickResult }
  | { kind: 'done' }
  | { kind: 'stopped' }
  | { kind: 'error'; message: string }

/** The terminal outcome of a run (the only events that end a subscription). */
export type RecommendJobOutcome = Extract<RecommendJobEventInput, { kind: 'result' | 'done' | 'stopped' | 'error' }>

/** One background run as the host holds it. */
export interface RecommendJob {
  id: string
  /** Search or download — decides how a subscriber applies the events. */
  kind: RecommendJobKind
  /** Workspace root the run was started for (the panel matches on it). */
  cwd: string
  /**
   * The panel session that started it. This is what lets a re-opened panel
   * re-attach the run to the exact parked session it belongs to.
   */
  sessionId: string
  /** The user's query, for the job list (no model prompt is kept here). */
  query: string
  /**
   * Download jobs only: the candidate ids the batch was asked to fetch. Together
   * with the `item` events it tells a re-opened panel what is still in flight.
   */
  pickIds: string[]
  status: RecommendJobStatus
  startedAt: number
  updatedAt: number
  /** Highest sequence number handed out so far (0 = nothing emitted yet). */
  lastSeq: number
  /** Latest progress frame, kept even after the log trims older ones. */
  progress: RecommendJobProgress | null
  result: RecommendRoundResult | null
  error: string | null
  events: RecommendJobEvent[]
}

/** What the job list route returns — enough to re-attach, small enough to poll. */
export interface RecommendJobSummary {
  id: string
  kind: RecommendJobKind
  cwd: string
  sessionId: string
  query: string
  status: RecommendJobStatus
  startedAt: number
  updatedAt: number
  progress: RecommendJobProgress | null
  error: string | null
  /** Whether a `result` event exists (its payload comes over the stream). */
  hasResult: boolean
  /**
   * Candidate ids this download job has already produced an outcome for. Lets a
   * re-opened panel tell “this session is missing results I have on disk” from
   * “nothing to recover” without replaying every parked job.
   */
  itemIds: string[]
  /**
   * Candidate ids still in flight (download jobs only): the batch's picks minus
   * `itemIds`. This is the set a re-opened panel shows as “downloading” — the
   * reverse of `itemIds`, which is why inferring it from `itemIds` lit up the
   * finished papers and hid the running ones.
   */
  pendingIds: string[]
  lastSeq: number
}

/** How many progress frames a job keeps (the log is a UI aid, not an audit). */
export const JOB_PROGRESS_CAP = 24

/** How many finished jobs stay parked on disk / in memory. */
export const JOB_LIMIT = 12

/** Terminal states — a subscriber of such a job replays and then stops. */
export function isTerminalStatus(status: RecommendJobStatus): boolean {
  return status !== 'running'
}

/** A fresh job id (no crypto dependency; the host keys jobs per process). */
export function newJobId(now: number, rand: () => number = Math.random): string {
  return `rj${now.toString(36)}${Math.floor(rand() * 0x1000000).toString(36)}`
}

/** Build one running job. */
export function createRecommendJob(
  init: { id: string; kind?: RecommendJobKind; cwd: string; sessionId: string; query: string; pickIds?: readonly string[] },
  now: number,
): RecommendJob {
  return {
    id: init.id,
    kind: init.kind ?? 'search',
    cwd: init.cwd,
    sessionId: init.sessionId,
    query: init.query,
    pickIds: [...(init.pickIds ?? [])],
    status: 'running',
    startedAt: now,
    updatedAt: now,
    lastSeq: 0,
    progress: null,
    result: null,
    error: null,
    events: [],
  }
}

/**
 * Keep every terminal event plus the newest `JOB_PROGRESS_CAP` progress frames.
 * A 500-candidate funnel emits hundreds of progress frames in a couple of
 * minutes; without trimming, a parked job list would grow without bound and the
 * replay on re-attach would re-render the whole (already-known) history.
 */
function trimProgress(events: RecommendJobEvent[]): RecommendJobEvent[] {
  const progress = events.filter((event) => event.kind === 'progress')
  if (progress.length <= JOB_PROGRESS_CAP) return events
  const keep = new Set(progress.slice(-JOB_PROGRESS_CAP).map((event) => event.seq))
  return events.filter((event) => event.kind !== 'progress' || keep.has(event.seq))
}

/**
 * Append one event, assigning the next sequence number. Pure: the caller swaps
 * the returned job into its registry (a shared mutable log is exactly what makes
 * “who saw which event” impossible to reason about once subscriptions overlap).
 */
export function appendJobEvent(job: RecommendJob, event: RecommendJobEventInput, now: number): RecommendJob {
  const seq = job.lastSeq + 1
  const entry = { seq, ...event } as RecommendJobEvent
  return {
    ...job,
    lastSeq: seq,
    updatedAt: now,
    events: trimProgress([...job.events, entry]),
    progress: event.kind === 'progress' ? event.progress : job.progress,
  }
}

/**
 * Close one run. Returns the job plus the terminal event to broadcast, so the
 * caller never has to re-derive “what do subscribers see” separately from “what
 * is stored”.
 */
export function settleJob(job: RecommendJob, outcome: RecommendJobOutcome, now: number): RecommendJob {
  const status: RecommendJobStatus = outcome.kind === 'result'
    ? 'done'
    : outcome.kind === 'stopped' ? 'stopped' : outcome.kind === 'error' ? 'error' : 'done'
  const closed = appendJobEvent({
    ...job,
    status,
    result: outcome.kind === 'result' ? outcome.result : job.result,
    error: outcome.kind === 'error' ? outcome.message : null,
  }, outcome, now)
  return closed
}

/** Shrink one job to what the list route / the disk needs. */
export function summarizeJob(job: RecommendJob): RecommendJobSummary {
  const itemIds = job.events.filter((event) => event.kind === 'item').map((event) => event.item.id)
  const done = new Set(itemIds)
  return {
    id: job.id,
    kind: job.kind,
    cwd: job.cwd,
    sessionId: job.sessionId,
    query: job.query,
    status: job.status,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    progress: job.progress,
    error: job.error,
    hasResult: job.result !== null,
    itemIds,
    pendingIds: job.pickIds.filter((id) => !done.has(id)),
    lastSeq: job.lastSeq,
  }
}

/**
 * Storage form: drop the transient progress frames (keep the newest one, which
 * makes a restored job list readable) and demote `running` to `stopped`.
 *
 * The demotion is the same rule the client applies to its parked sessions: a
 * `dsh web` restart kills every in-flight run, so a job file that still claimed
 * `running` would make the panel wait forever for events that can never come.
 */
export function jobForStorage(job: RecommendJob): RecommendJob {
  const last = job.events.filter((event) => event.kind === 'progress').slice(-1)
  const terminal = job.events.filter((event) => event.kind !== 'progress')
  const status: RecommendJobStatus = job.status === 'running' ? 'stopped' : job.status
  return { ...job, status, events: [...last, ...terminal] }
}

/** Serialize the parked jobs for `<storageDir>/recommend-jobs-<hash>.json`. */
export function serializeJobs(jobs: readonly RecommendJob[]): string {
  return JSON.stringify({ jobs: jobs.map(jobForStorage) })
}

/** Read back one stored job; null when the record is unusable. */
function parseStoredJob(raw: unknown): RecommendJob | null {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '') return null
  const status = record.status === 'done' || record.status === 'error' ? record.status : 'stopped'
  const events = Array.isArray(record.events)
    ? (record.events as unknown[]).map(parseStoredEvent).filter((event): event is RecommendJobEvent => event !== null)
    : []
  const progress = events.filter((event) => event.kind === 'progress').at(-1)
  const result = events.filter((event) => event.kind === 'result').at(-1)
  return {
    id: record.id,
    // Older files predate downloads entirely, so a missing kind means search.
    kind: record.kind === 'download' ? 'download' : 'search',
    cwd: typeof record.cwd === 'string' ? record.cwd : '',
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
    query: typeof record.query === 'string' ? record.query : '',
    pickIds: Array.isArray(record.pickIds) ? (record.pickIds as unknown[]).filter((id): id is string => typeof id === 'string') : [],
    status,
    startedAt: typeof record.startedAt === 'number' ? record.startedAt : 0,
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
    lastSeq: typeof record.lastSeq === 'number' ? record.lastSeq : events.length,
    progress: progress === undefined ? null : progress.progress,
    result: result === undefined ? null : result.result,
    error: typeof record.error === 'string' ? record.error : null,
    events,
  }
}

/** Read back one stored event (unknown kinds are dropped, not guessed at). */
function parseStoredEvent(raw: unknown): RecommendJobEvent | null {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const seq = typeof record.seq === 'number' ? record.seq : 0
  if (seq <= 0) return null
  if (record.kind === 'result' && typeof record.result === 'object' && record.result !== null) {
    return { seq, kind: 'result', result: record.result as RecommendRoundResult }
  }
  if (record.kind === 'item' && typeof record.item === 'object' && record.item !== null) {
    return { seq, kind: 'item', item: record.item as RecommendPickResult }
  }
  if (record.kind === 'error') return { seq, kind: 'error', message: typeof record.message === 'string' ? record.message : '' }
  if (record.kind === 'stopped') return { seq, kind: 'stopped' }
  if (record.kind === 'done') return { seq, kind: 'done' }
  if (record.kind === 'progress') {
    const progress = (typeof record.progress === 'object' && record.progress !== null ? record.progress : {}) as Record<string, unknown>
    return {
      seq,
      kind: 'progress',
      progress: {
        stage: typeof progress.stage === 'string' ? progress.stage : 'fetch',
        message: typeof progress.message === 'string' ? progress.message : '',
        ...(typeof progress.round === 'number' ? { round: progress.round } : {}),
        ...(typeof progress.completed === 'number' ? { completed: progress.completed } : {}),
        ...(typeof progress.done === 'number' ? { done: progress.done } : {}),
        ...(typeof progress.total === 'number' ? { total: progress.total } : {}),
      },
    }
  }
  return null
}

/** Parse the parked jobs file; anything unreadable degrades to an empty list. */
export function parseJobsFile(raw: string | null): RecommendJob[] {
  if (raw === null || raw === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
  if (!Array.isArray(record.jobs)) return []
  return (record.jobs as unknown[])
    .map(parseStoredJob)
    .filter((job): job is RecommendJob => job !== null)
}

/**
 * Enforce the job cap. Running jobs are never evicted (the user is watching
 * them); among the rest the least recently touched go first.
 */
export function capJobs(jobs: readonly RecommendJob[], limit = JOB_LIMIT): RecommendJob[] {
  if (jobs.length <= limit) return [...jobs]
  const running = jobs.filter((job) => job.status === 'running')
  const parked = jobs
    .filter((job) => job.status !== 'running')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, Math.max(0, limit - running.length))
  const keep = new Set([...running, ...parked].map((job) => job.id))
  return jobs.filter((job) => keep.has(job.id))
}
