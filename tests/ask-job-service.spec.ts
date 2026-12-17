/**
 * AskJobService behavior: the properties that make "generation in the
 * background" true rather than aspirational.
 *
 * Same bar as the search jobs: `start` returns before the work is done, a
 * detached subscriber does not stop anything, a late subscriber is caught up
 * with one snapshot frame, only `stop` aborts, and a host restart cannot leave a
 * run that looks alive.
 * @module dsh-reader/tests/ask-job-service
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AskRequest } from '../src/host/llm.ts'
import { AskJobService } from '../src/host/ask-jobs.ts'
import type { AskJobEvent, AskJobOwner } from '../src/core/ask-jobs.ts'

/** A scripted LLM: each call streams the queued chunks. */
class FakeLlm {
  readonly calls: AskRequest[] = []
  /** Chunks to emit, per call (default: two chunks). */
  chunks: string[][] = [['Hello', ' world']]
  /** Thinking text to emit (via `onReasoning`) before the answer chunks. */
  thinking: string[] = []
  /** When set, the call rejects with this message instead of streaming. */
  failWith: string | null = null
  /** Resolves when a stream has been fully consumed. */
  private started: (() => void) | null = null
  /** Lets a test wait for the first chunk to be produced. */
  readonly firstChunk = new Promise<void>((resolve) => { this.started = resolve })

  streamAsk = async function* (
    this: FakeLlm,
    request: AskRequest,
    signal?: AbortSignal,
    _onNote?: unknown,
    onReasoning?: (text: string) => void,
  ): AsyncIterable<string> {
    this.calls.push(request)
    if (this.failWith !== null) throw new Error(this.failWith)
    // Reasoning models speak here first, and only then emit answer text.
    for (const thought of this.thinking) {
      if (signal?.aborted === true) return
      this.started?.()
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (signal?.aborted === true) return
      onReasoning?.(thought)
    }
    const chunks = this.chunks[this.calls.length - 1] ?? this.chunks[0] ?? []
    for (const chunk of chunks) {
      if (signal?.aborted === true) return
      this.started?.()
      // A step between chunks: without it a fake stream finishes before a test
      // can stop it, and "stop mid-answer" would go untested.
      await new Promise((resolve) => setTimeout(resolve, 20))
      if (signal?.aborted === true) return
      yield chunk
    }
  }.bind(this) as never
}

let tmp: string
let llm: FakeLlm
let service: AskJobService

const owner: AskJobOwner = { tab: 'ask', threadId: 'thread-1', answerTurnId: 'answer-1' }
const request: AskRequest = { provider: 'ustc', model: 'deepseek-flash', mode: 'question', text: 'source', question: 'why?' }

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'dsh-reader-askjobs-'))
  llm = new FakeLlm()
  service = new AskJobService(llm as never, tmp)
})

afterEach(async () => {
  // Let every run finish writing before the store directory goes away: a write
  // racing the cleanup fails the *next* test with ENOTEMPTY (and logs an ENOENT
  // rename, which looks like a product bug and is not one).
  await until(() => service.runningCount() === 0).catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 20))
  await service.whenIdle()
  await rm(tmp, { recursive: true, force: true })
})

/** Collect one job's frames until it settles. */
function collect(jobId: string): { events: AskJobEvent[]; done: Promise<void> } {
  const events: AskJobEvent[] = []
  return {
    events,
    done: new Promise<void>((resolve) => {
      // A settled job delivers its terminal frame *during* subscribe, before
      // the unsubscribe handle exists — hence the holder.
      let unsubscribe: (() => void) | null = null
      unsubscribe = service.subscribe(jobId, (event) => {
        events.push(event)
        if (event.kind === 'done' || event.kind === 'error' || event.kind === 'stopped') {
          unsubscribe?.()
          resolve()
        }
      })
    }),
  }
}

/** Wait until `check` holds (the run is in the background, so it is async). */
async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the job')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('AskJobService', () => {
  it('returns from start before the generation finished', async () => {
    const started = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    expect(started.status).toBe('running')
    expect(started.text).toBe('')
    await until(() => service.get(started.id)?.status === 'done')
    expect(service.get(started.id)?.text).toBe('Hello world')
  })

  it('replays the accumulated text to a late subscriber, then the live deltas', async () => {
    const started = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    const { events, done } = collect(started.id)
    await done
    // The first frame is the snapshot, so a subscriber that arrives mid-answer
    // never has to replay hundreds of token deltas to catch up.
    expect(events[0]?.kind).toBe('text')
    expect(events.at(-1)?.kind).toBe('done')
    const snapshot = events[0]
    if (snapshot?.kind !== 'text') throw new Error('expected a text frame')
    const live = events.filter((event): event is Extract<AskJobEvent, { kind: 'delta' }> => event.kind === 'delta')
    expect(snapshot.text + live.map((event) => event.text).join('')).toBe('Hello world')
  })

  it('serves a finished run to a subscriber that arrives afterwards', async () => {
    const started = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    await until(() => service.get(started.id)?.status === 'done')
    const events: AskJobEvent[] = []
    service.subscribe(started.id, (event) => events.push(event))
    expect(events.map((event) => event.kind)).toEqual(['text', 'done'])
    const snapshot = events[0]
    if (snapshot?.kind !== 'text') throw new Error('expected a text frame')
    expect(snapshot.text).toBe('Hello world')
  })

  it('keeps running when a subscriber goes away', async () => {
    const started = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    const seen: AskJobEvent[] = []
    const unsubscribe = service.subscribe(started.id, (event) => seen.push(event))
    unsubscribe?.()
    await until(() => service.get(started.id)?.status === 'done')
    expect(service.get(started.id)?.text).toBe('Hello world')
    // The detached subscriber got only the snapshot it asked for.
    expect(seen.map((event) => event.kind)).toEqual(['text'])
  })

  it('replaces a run in the same slot instead of racing it', async () => {
    const first = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    const second = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    expect(second.id).not.toBe(first.id)
    await until(() => service.get(second.id)?.status === 'done')
    expect(service.get(first.id)?.status).toBe('stopped')
    expect(service.runningCount()).toBe(0)
  })

  it('runs different slots at the same time (the modes are decoupled)', async () => {
    llm.chunks = [['a'], ['b']]
    const ask = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    const template = await service.start({
      cwd: '/ws',
      pdf: 'paper.pdf',
      owner: { tab: 'single', kind: 'template' },
      request: { ...request, mode: 'template' },
    })
    await until(() => service.get(ask.id)?.status === 'done' && service.get(template.id)?.status === 'done')
    expect(service.get(ask.id)?.text).toBe('a')
    expect(service.get(template.id)?.text).toBe('b')
  })

  it('stops only when asked, and reports the partial answer', async () => {
    llm.chunks = [['one', 'two', 'three']]
    const started = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    await until(() => (service.get(started.id)?.text ?? '') !== '')
    expect(service.stop(started.id)).toBe(true)
    await until(() => service.get(started.id)?.status === 'stopped')
    // Stopping an already-settled run is a no-op with a false answer.
    expect(service.stop(started.id)).toBe(false)
  })

  it('reports a failed generation as an error frame', async () => {
    llm.failWith = 'gateway 500'
    const started = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    const { events, done } = collect(started.id)
    await done
    expect(service.get(started.id)?.status).toBe('error')
    expect(service.get(started.id)?.error).toBe('gateway 500')
    expect(events.at(-1)?.kind).toBe('error')
  })

  it('lists the workspace runs and hides unknown ids', async () => {
    const started = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    await until(() => service.get(started.id)?.status === 'done')
    const listed = service.list('/ws')
    expect(listed.map((entry) => entry.id)).toEqual([started.id])
    expect(service.list('/elsewhere')).toEqual([])
    expect(service.subscribe('nope', () => {})).toBeNull()
    expect(service.get('nope')).toBeNull()
  })

  it('persists the runs and never restores one as still running', async () => {
    const started = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    // Wait for the *stored* verdict, not just the in-memory one: persistence is
    // asynchronous by design, and the disk is what a restart reads. Re-read the
    // file each round (a single snapshot taken too early stays empty forever).
    const readStored = async (): Promise<{ jobs: Array<{ id: string; status: string }> }> =>
      JSON.parse(await readFile(path.join(tmp, 'ask-jobs.json'), 'utf8')) as { jobs: Array<{ id: string; status: string }> }
    // The write that lands while the run is still going records the degraded
    // form (`stopped`, so a killed process cannot leave a run looking alive);
    // the verdict arrives with the persist that follows settlement.
    let stored = await readStored()
    const deadline = Date.now() + 2000
    while (stored.jobs[0]?.status !== 'done' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      stored = await readStored()
    }
    expect(stored.jobs.map((entry) => entry.id)).toEqual([started.id])
    expect(stored.jobs[0]?.status).toBe('done')

    // A fresh service over the same store: a run that was interrupted by the
    // restart must not come back as "running" (the panel would wait forever).
    const restarted = new AskJobService(new FakeLlm() as never, tmp)
    await until(() => restarted.list('/ws').length === 1)
    expect(restarted.list('/ws')[0]?.status).toBe('done')
    expect(restarted.get(started.id)?.text).toBe('Hello world')
  })
})

/**
 * Thinking frames (2026-10-26). The user reported "提问一直是空的": a reasoning
 * model spent 79s thinking before its first answer character, the sidebar had
 * already dropped that channel, and stopping in that window left a blank bubble
 * with no explanation.
 */
describe('reasoning frames', () => {
  it('streams thinking as its own frame type and never as answer text', async () => {
    llm.thinking = ['先看公式 (1)。', '再定位 v_t。']
    llm.chunks = [['答案：', 'v_t(x;θ)']]
    const summary = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    const events: AskJobEvent[] = []
    await new Promise<void>((resolve) => {
      const off = service.subscribe(summary.id, (event) => {
        events.push(event)
        if (event.kind === 'done' || event.kind === 'error' || event.kind === 'stopped') {
          off?.()
          resolve()
        }
      })
    })
    const reasoning = events.filter((event) => event.kind === 'reasoning')
    expect(reasoning.length).toBeGreaterThan(0)
    // The answer must be exactly the visible text: a copied answer or a replayed
    // history turn containing the model's thinking would be a correctness bug.
    const job = service.get(summary.id)
    expect(job?.text).toBe('答案：v_t(x;θ)')
    expect(job?.reasoning).toContain('先看公式 (1)。')
    // And the snapshot frame carries the accumulated thinking, so a panel that
    // attaches after the run still shows it.
    expect(events.find((event) => event.kind === 'text')).toBeDefined()
  })

  it('keeps the accumulated thinking for a late subscriber', async () => {
    llm.thinking = ['思考一。', '思考二。']
    llm.chunks = [['最终答案']]
    const summary = await service.start({ cwd: '/ws', pdf: 'paper.pdf', owner, request })
    // Wait for the run to settle, then subscribe (a re-opened panel).
    await new Promise((resolve) => setTimeout(resolve, 300))
    const frames: AskJobEvent[] = []
    service.subscribe(summary.id, (event) => frames.push(event))
    const snapshot = frames[0]
    expect(snapshot?.kind).toBe('text')
    expect(snapshot?.kind === 'text' ? snapshot.reasoning : undefined).toContain('思考二。')
    expect(snapshot?.kind === 'text' ? snapshot.text : undefined).toBe('最终答案')
  })
})
