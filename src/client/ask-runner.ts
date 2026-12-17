/**
 * ask-runner: the client half of the host's background AI generations.
 *
 * Background: a generation used to be owned by the component that started it.
 * Closing the reader (or switching documents, or reloading) aborted the model
 * mid-sentence, and a single shared "last run" slot meant running a template
 * wiped the ask tab's regenerate button. The host now runs generations as jobs
 * (`src/host/ask-jobs.ts`); this module is the client side of that deal:
 *
 * - it is a **module-level singleton**, so unmounting a panel never detaches the
 *   run (a component effect would be torn down with the component — the exact
 *   failure being fixed) and several modes may stream at the same time;
 * - every run lives in a **slot** (one ask thread, or one single-shot mode), so
 *   modes cannot clobber each other's progress, error, or regenerate target;
 * - it can **re-attach** to a run it never saw start (`resume`), which is what
 *   makes "close the window, come back later" recoverable — the first frame the
 *   host sends is the output so far.
 * @module dsh-reader/client/ask-runner
 */

import { askOwnerKey, type AskJobEvent, type AskJobNote, type AskJobOwner, type AskJobRequest, type AskJobStatus } from '../core/ask-jobs.ts'
import type { AskJobSummary } from '../core/ask-jobs.ts'
import { ReaderApi } from './api.ts'

/** The live state of one slot. */
export interface AskSlotState {
  /** Host job id ('' while the start request is still in flight). */
  jobId: string
  status: AskJobStatus
  /** Output so far (the answer text, or a single-shot result). */
  text: string
  /** Chain-of-thought so far (reasoning models); progress, never the answer. */
  reasoning: string
  /** Newest progress note (retrying / re-asking), null when none. */
  note: AskJobNote | null
  error: string | null
  startedAt: number
  /** Workspace + document the run belongs to (a re-run needs both). */
  cwd: string
  pdf: string
  owner: AskJobOwner
  /** What started the run — kept so the slot can be re-run verbatim. */
  request: AskJobRequest
}

/** Identify one slot: a document plus the mode that owns it. */
export function askSlotKey(cwd: string, pdf: string, owner: AskJobOwner): string {
  return `${cwd}\u0000${pdf}\u0000${askOwnerKey(owner)}`
}

/**
 * The reader's live generations, shared by every panel instance.
 *
 * Exported as a class so tests can build isolated instances; the app uses the
 * singleton below it.
 */
export class AskRunner {
  private readonly slots = new Map<string, AskSlotState>()
  /** Detach handles for live subscriptions, by slot. */
  private readonly detach = new Map<string, () => void>()
  private readonly listeners = new Set<() => void>()
  private readonly api = new ReaderApi()
  /** Bumped on every change; `useSyncExternalStore` needs a stable snapshot. */
  private version = 0

  /** Subscribe to any change (deltas included — streaming needs the renders). */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** The snapshot React reads: a monotonic version, stable between changes. */
  getVersion = (): number => this.version

  private bump(): void {
    this.version += 1
    for (const listener of [...this.listeners]) listener()
  }

  /** One slot's state (null when that slot has never run here). */
  slot(key: string): AskSlotState | null {
    return this.slots.get(key) ?? null
  }

  /** How many generations are in flight (the toolbar badge). */
  runningCount(): number {
    let count = 0
    for (const slot of this.slots.values()) if (slot.status === 'running') count += 1
    return count
  }

  /** Slots currently streaming (used by the toolbar and by tests). */
  runningSlots(): string[] {
    return [...this.slots.entries()].filter(([, slot]) => slot.status === 'running').map(([key]) => key)
  }

  private set(key: string, next: AskSlotState): void {
    this.slots.set(key, next)
    this.bump()
  }

  /**
   * Start (or re-run) one slot.
   *
   * The slot is registered optimistically as running so the panel shows progress
   * from the first click; the host replaces any run already in this slot, so a
   * re-run cannot race the previous one.
   */
  async run(input: { cwd: string; pdf: string; owner: AskJobOwner; request: AskJobRequest }): Promise<void> {
    await this.startSlot(input, () => this.api.startAskJob(input))
  }

  /**
   * Start the whole-notes summarize for one document.
   *
   * Its request is built host-side from the PDF's own annotations and its file
   * is written when the run settles, so the client only names the document —
   * which is also why a regenerate simply asks again (the annotations may have
   * changed since).
   */
  async runSummarize(input: { cwd: string; pdf: string; provider: string; model: string; reasoningEffort?: string }): Promise<void> {
    const owner: AskJobOwner = { tab: 'single', kind: 'summarize' }
    const request: AskJobRequest = {
      provider: input.provider,
      model: input.model,
      mode: 'summarize',
      text: '',
      ...(input.reasoningEffort !== undefined && input.reasoningEffort !== '' ? { reasoningEffort: input.reasoningEffort } : {}),
    }
    await this.startSlot({ cwd: input.cwd, pdf: input.pdf, owner, request }, () => this.api.startSummarizeJob({
      cwd: input.cwd,
      pdf: input.pdf,
      provider: input.provider,
      model: input.model,
      ...(input.reasoningEffort !== undefined && input.reasoningEffort !== '' ? { reasoningEffort: input.reasoningEffort } : {}),
    }))
  }

  /** Register a slot optimistically, ask the host to start it, attach. */
  private async startSlot(
    base: { cwd: string; pdf: string; owner: AskJobOwner; request: AskJobRequest },
    starter: () => Promise<{ ok: true; value: { job: AskJobSummary } } | { ok: false; error: { message: string } }>,
  ): Promise<void> {
    const key = askSlotKey(base.cwd, base.pdf, base.owner)
    this.detach.get(key)?.()
    this.detach.delete(key)
    this.set(key, {
      jobId: '',
      status: 'running',
      text: '',
      reasoning: '',
      note: null,
      error: null,
      startedAt: Date.now(),
      cwd: base.cwd,
      pdf: base.pdf,
      owner: base.owner,
      request: base.request,
    })
    const started = await starter()
    if (!started.ok) {
      const current = this.slots.get(key)
      if (current === undefined) return
      this.set(key, { ...current, status: 'error', error: started.error.message })
      return
    }
    const job = started.value.job
    const current = this.slots.get(key)
    // A stop() while the start was in flight: keep the local verdict, but let
    // the host know about the job that now exists.
    if (current !== undefined && current.status === 'stopped') {
      void this.api.stopAskJob(job.id)
      this.set(key, { ...current, jobId: job.id })
      return
    }
    this.set(key, {
      jobId: job.id,
      status: job.status,
      text: job.text,
      reasoning: job.reasoning,
      note: null,
      error: job.error,
      startedAt: job.startedAt,
      cwd: job.cwd,
      pdf: job.pdf,
      owner: job.owner,
      request: job.request,
    })
    if (job.status === 'running') void this.attach(key, job.id)
  }

  /** Stop the run of one slot (a no-op once it settled). */
  async stop(key: string): Promise<void> {
    const slot = this.slots.get(key)
    if (slot === undefined || slot.status !== 'running') return
    this.set(key, { ...slot, status: 'stopped', note: null })
    if (slot.jobId !== '') await this.api.stopAskJob(slot.jobId)
  }

  /**
   * Re-attach every run of one document.
   *
   * Called when a panel opens. Finished runs restore their output and their
   * regenerate target — which is how "close the window mid-answer, come back
   * later" ends with the answer on screen instead of a lost button.
   */
  async resume(cwd: string, pdf: string): Promise<void> {
    if (cwd === '' || pdf === '') return
    const listed = await this.api.listAskJobs(cwd)
    if (!listed.ok) return
    const seen = new Set<string>()
    for (const job of listed.value.jobs) {
      if (job.pdf !== pdf) continue
      const key = askSlotKey(cwd, pdf, job.owner)
      // The list is newest first: keep the newest run per slot.
      if (seen.has(key)) continue
      seen.add(key)
      const existing = this.slots.get(key)
      if (existing !== undefined) {
        // A live subscription to the same job already has fresher state.
        if (existing.jobId === job.id && existing.status === 'running' && this.detach.has(key)) continue
        // A settled job never overwrites newer local state (a run started here
        // after this job finished would otherwise be reverted).
        if (existing.jobId === job.id && existing.status === job.status) continue
        if (existing.startedAt > job.updatedAt) continue
      }
      if (job.status === 'running') {
        const current = this.slots.get(key)
        // Never clobber a slot that is already streaming this very job.
        if (current?.jobId === job.id && this.detach.has(key)) continue
      }
      this.set(key, {
        jobId: job.id,
        status: job.status,
        text: job.text,
        reasoning: job.reasoning,
        note: null,
        error: job.error,
        startedAt: job.startedAt,
        cwd: job.cwd,
        pdf: job.pdf,
        owner: job.owner,
        request: job.request,
      })
      if (job.status === 'running') void this.attach(key, job.id)
    }
  }

  /** Follow one job's frames into its slot until it settles. */
  private async attach(key: string, jobId: string): Promise<void> {
    const controller = new AbortController()
    const detach = (): void => controller.abort()
    this.detach.set(key, detach)
    try {
      for await (const event of this.api.streamAskJob(jobId, controller.signal)) {
        // A replaced slot must not keep painting itself from an old stream.
        if (this.slots.get(key)?.jobId !== jobId && this.slots.get(key)?.status === 'running') return
        if (this.apply(key, jobId, event)) break
      }
    } catch {
      // A dropped transport is not a verdict: the host job keeps running, and
      // the next `resume` (or a panel reopen) re-attaches to it.
    } finally {
      if (this.detach.get(key) === detach) this.detach.delete(key)
    }
  }

  /** Fold one frame into its slot. Returns whether the stream is finished. */
  private apply(key: string, jobId: string, event: AskJobEvent): boolean {
    const slot = this.slots.get(key)
    if (slot === undefined || slot.jobId !== jobId) return true
    switch (event.kind) {
      case 'text':
        // The snapshot frame carries the thinking accumulated so far too, so a
        // panel that attaches mid-answer shows live progress immediately
        // instead of waiting for the next reasoning delta.
        this.set(key, { ...slot, text: event.text, reasoning: event.reasoning ?? slot.reasoning })
        return false
      case 'delta':
        this.set(key, { ...slot, text: slot.text + event.text })
        return false
      case 'reasoning':
        this.set(key, { ...slot, reasoning: slot.reasoning + event.text })
        return false
      case 'note':
        this.set(key, { ...slot, note: event.note })
        return false
      case 'done':
        this.set(key, { ...slot, status: 'done', note: null })
        return true
      case 'stopped':
        this.set(key, { ...slot, status: 'stopped', note: null })
        return true
      case 'error':
        this.set(key, { ...slot, status: 'error', note: null, error: event.message })
        return true
      default:
        return false
    }
  }
}

/** The reader's single generation runner (module-level, so panels come and go). */
export const askRunner = new AskRunner()
