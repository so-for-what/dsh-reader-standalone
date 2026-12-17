/**
 * AskRunner behavior: the client half of background generation.
 *
 * Three user-visible promises are tested here:
 * - a run is registered the moment it is asked for, and its text lands in the
 *   right slot (no delta lost between "clicked run" and "host answered");
 * - two modes never share a slot, so one cannot disable or overwrite the other;
 * - `resume` brings back a run that finished while the panel was closed —
 *   including what it takes to regenerate it.
 * @module dsh-reader/tests/ask-runner
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AskRunner, askSlotKey } from '../src/client/ask-runner.ts'
import type { AskJobOwner, AskJobSummary } from '../src/core/ask-jobs.ts'

const ASK_OWNER: AskJobOwner = { tab: 'ask', threadId: 't1', answerTurnId: 'a1' }
const TEMPLATE_OWNER: AskJobOwner = { tab: 'single', kind: 'template' }
const REQUEST = { provider: 'ustc', model: 'deepseek-flash', mode: 'question' as const, text: 'source', question: 'why?' }

/** One fake host: a controllable job per slot plus its frame script. */
class FakeHost {
  readonly jobs = new Map<string, AskJobSummary>()
  /** Delta chunks to send per job, after the snapshot frame. */
  readonly chunks = new Map<string, string[]>()
  /** Thinking frames to send per job, before its answer deltas. */
  readonly thinking = new Map<string, string[]>()
  readonly stopped: string[] = []
  private seq = 0

  /** The newest job started for an owner. */
  job(owner: AskJobOwner): AskJobSummary | undefined {
    return [...this.jobs.values()].filter((job) => JSON.stringify(job.owner) === JSON.stringify(owner)).at(-1)
  }

  start(owner: AskJobOwner, running = true): AskJobSummary {
    this.seq += 1
    const job: AskJobSummary = {
      id: `job${this.seq}`,
      cwd: '/ws',
      pdf: 'paper.pdf',
      owner,
      request: REQUEST,
      status: running ? 'running' : 'done',
      text: running ? '' : 'finished answer',
      reasoning: '',
      error: null,
      startedAt: 1000 + this.seq,
      updatedAt: 1000 + this.seq,
    }
    this.jobs.set(job.id, job)
    return job
  }

  async handle(input: string, init?: RequestInit): Promise<Response> {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
    if (input.endsWith('/ask/start')) {
      const owner = body.owner as AskJobOwner
      const existing = this.job(owner)
      // A second run in the same slot replaces the first, as the host does.
      for (const [id, job] of this.jobs) {
        if (JSON.stringify(job.owner) === JSON.stringify(owner)) this.jobs.set(id, { ...job, status: 'stopped' })
      }
      const job = this.jobs.get(this.start(owner).id)!
      if (existing !== undefined) this.chunks.set(job.id, this.chunks.get(existing.id) ?? [])
      return json({ ok: true, value: { job } })
    }
    if (input.endsWith('/ask/stream')) {
      const jobId = typeof body.jobId === 'string' ? body.jobId : ''
      const job = this.jobs.get(jobId)
      if (job === undefined) return sse([errorFrame(1)])
      const deltas = this.chunks.get(jobId) ?? []
      const thoughts = this.thinking.get(jobId) ?? []
      let seq = 1
      const frames = [`event: text\ndata: ${JSON.stringify({ kind: 'text', seq, text: job.text, reasoning: job.reasoning })}\n\n`]
      for (const thought of thoughts) {
        seq += 1
        frames.push(`event: reasoning\ndata: ${JSON.stringify({ kind: 'reasoning', seq, text: thought })}\n\n`)
      }
      for (const delta of deltas) {
        seq += 1
        frames.push(`event: delta\ndata: ${JSON.stringify({ kind: 'delta', seq, text: delta })}\n\n`)
      }
      seq += 1
      frames.push(`event: done\ndata: ${JSON.stringify({ kind: 'done', seq })}\n\n`)
      this.jobs.set(jobId, { ...job, status: 'done', text: job.text + deltas.join('') })
      return sse(frames)
    }
    if (input.endsWith('/ask/jobs')) {
      return json({ ok: true, value: { jobs: [...this.jobs.values()] } })
    }
    if (input.endsWith('/ask/stop')) {
      const jobId = typeof body.jobId === 'string' ? body.jobId : ''
      this.stopped.push(jobId)
      const job = this.jobs.get(jobId)
      if (job !== undefined) this.jobs.set(jobId, { ...job, status: 'stopped' })
      return json({ ok: true, value: { stopped: true } })
    }
    return json({ ok: false, error: { code: 'not-found', message: input } }, 404)
  }
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function sse(frames: readonly string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function errorFrame(seq: number): string {
  return `event: error\ndata: ${JSON.stringify({ kind: 'error', seq, message: 'boom' })}\n\n`
}

let host: FakeHost
let runner: AskRunner

beforeEach(() => {
  host = new FakeHost()
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => host.handle(input, init))
  runner = new AskRunner()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Wait until a condition holds (the runner is asynchronous by nature). */
async function until(check: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

describe('AskRunner.run', () => {
  it('registers the slot at once and files the streamed answer into it', async () => {
    host.chunks.set('job1', ['partial ', 'answer'])
    const key = askSlotKey('/ws', 'paper.pdf', ASK_OWNER)
    const running = runner.run({ cwd: '/ws', pdf: 'paper.pdf', owner: ASK_OWNER, request: REQUEST })
    // Optimistic: the panel shows progress from the click, not from the host's reply.
    expect(runner.slot(key)?.status).toBe('running')
    await running
    await until(() => runner.slot(key)?.status === 'done')
    expect(runner.slot(key)?.text).toBe('partial answer')
    expect(runner.runningCount()).toBe(0)
  })

  it('keeps two modes in independent slots', async () => {
    host.chunks.set('job1', ['ask '])
    host.chunks.set('job2', ['template '])
    const askKey = askSlotKey('/ws', 'paper.pdf', ASK_OWNER)
    const templateKey = askSlotKey('/ws', 'paper.pdf', TEMPLATE_OWNER)
    await Promise.all([
      runner.run({ cwd: '/ws', pdf: 'paper.pdf', owner: ASK_OWNER, request: REQUEST }),
      runner.run({ cwd: '/ws', pdf: 'paper.pdf', owner: TEMPLATE_OWNER, request: { ...REQUEST, mode: 'template' } }),
    ])
    await until(() => runner.runningCount() === 0)
    // Neither run touched the other's slot: this is the "解耦" the user asked for.
    expect(runner.slot(askKey)?.text).toBe('ask ')
    expect(runner.slot(templateKey)?.text).toBe('template ')
    expect(runner.slot(askKey)?.owner).toEqual(ASK_OWNER)
    expect(runner.slot(templateKey)?.owner).toEqual(TEMPLATE_OWNER)
  })

  it('reports a host refusal in the slot instead of hanging', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(json({ ok: false, error: { code: 'internal', message: 'nope' } }, 500)))
    const key = askSlotKey('/ws', 'paper.pdf', ASK_OWNER)
    await runner.run({ cwd: '/ws', pdf: 'paper.pdf', owner: ASK_OWNER, request: REQUEST })
    expect(runner.slot(key)?.status).toBe('error')
    expect(runner.slot(key)?.error).toBe('nope')
    expect(runner.runningCount()).toBe(0)
  })
})

describe('AskRunner.resume', () => {
  it('restores a finished run: its output and its regenerate target', async () => {
    host.start(ASK_OWNER, false)
    await runner.resume('/ws', 'paper.pdf')
    const slot = runner.slot(askSlotKey('/ws', 'paper.pdf', ASK_OWNER))
    expect(slot?.status).toBe('done')
    expect(slot?.text).toBe('finished answer')
    // The request rides along, which is what keeps 重新生成 alive after the
    // panel was closed and reopened.
    expect(slot?.request).toEqual(REQUEST)
    expect(slot?.cwd).toBe('/ws')
    expect(slot?.pdf).toBe('paper.pdf')
  })

  it('re-attaches to a run still in flight', async () => {
    host.chunks.set('job1', ['tail'])
    host.start(ASK_OWNER)
    await runner.resume('/ws', 'paper.pdf')
    await until(() => runner.slot(askSlotKey('/ws', 'paper.pdf', ASK_OWNER))?.status === 'done')
    expect(runner.slot(askSlotKey('/ws', 'paper.pdf', ASK_OWNER))?.text).toBe('tail')
  })

  it('ignores another document\u2019s runs', async () => {
    const other = host.start(ASK_OWNER, false)
    host.jobs.set(other.id, { ...other, pdf: 'somewhere-else.pdf' })
    await runner.resume('/ws', 'paper.pdf')
    expect(runner.slot(askSlotKey('/ws', 'paper.pdf', ASK_OWNER))).toBeNull()
  })
})

describe('AskRunner.stop', () => {
  it('marks the slot stopped and asks the host to abort the run', async () => {
    // A stream that never ends: the run stays in flight until stopped.
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      if (input.endsWith('/ask/stream')) {
        const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(`event: text\ndata: ${JSON.stringify({ kind: 'text', seq: 1, text: '' })}\n\n`)) } })
        return Promise.resolve(new Response(stream, { status: 200 }))
      }
      return host.handle(input, init)
    })
    const key = askSlotKey('/ws', 'paper.pdf', ASK_OWNER)
    await runner.run({ cwd: '/ws', pdf: 'paper.pdf', owner: ASK_OWNER, request: REQUEST })
    await runner.stop(key)
    expect(runner.slot(key)?.status).toBe('stopped')
    expect(host.stopped).toEqual(['job1'])
  })
})

/**
 * Thinking frames (2026-10-26). The slot carries the chain of thought so the
 * panel can show "正在思考" during the long silent stretch before the first
 * answer character — and so a stop in that window is explainable.
 */
describe('AskRunner.reasoning', () => {
  it('accumulates thinking into the slot without touching the answer', async () => {
    const key = askSlotKey('/ws', 'paper.pdf', ASK_OWNER)
    host.thinking.set('job1', ['先看公式 (1)。', '再定位 v_t。'])
    host.chunks.set('job1', ['答案'])
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => host.handle(input, init))
    await runner.run({ cwd: '/ws', pdf: 'paper.pdf', owner: ASK_OWNER, request: REQUEST })
    await until(() => runner.slot(key)?.status === 'done')
    const slot = runner.slot(key)
    expect(slot?.reasoning).toBe('先看公式 (1)。再定位 v_t。')
    expect(slot?.text).toBe('答案')
  })

  it('restores the accumulated thinking from the snapshot frame', async () => {
    // A panel attaching after the run gets everything in one frame — including
    // the thinking — instead of replaying a delta log.
    const key = askSlotKey('/ws', 'paper.pdf', ASK_OWNER)
    const job = host.start(ASK_OWNER, false)
    host.jobs.set(job.id, { ...job, reasoning: '已经想完的思考内容', text: '答案' })
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => host.handle(input, init))
    await runner.resume('/ws', 'paper.pdf')
    expect(runner.slot(key)?.reasoning).toBe('已经想完的思考内容')
    expect(runner.slot(key)?.text).toBe('答案')
  })
})
