/**
 * Wire-contract tests for the background-generation routes.
 *
 * Why this file exists: the client builds one payload shape and the host
 * validates another, and neither half can see the other's. The first version
 * of `/ask/start` parsed the *whole* payload for the generation parameters while
 * the client nested them under `request`, so every run was rejected with
 * "malformed request" — and the service/runner tests could not catch it,
 * because one calls the service directly and the other stubs `fetch`.
 *
 * So these tests take the payload the client actually sends (captured from
 * `ReaderApi` with a stubbed fetch) and feed it to the host's own parser. A
 * rename on either side fails here.
 * @module dsh-reader/tests/ask-route
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReaderApi } from '../src/client/api.ts'
import { isAskJobProgressFrame, parseAskStart, parseSummarizeStart } from '../src/host/routes.ts'
import type { AskJobOwner } from '../src/core/ask-jobs.ts'

/** Run one client call and hand back the JSON body it posted. */
async function captureBody(send: (api: ReaderApi) => Promise<unknown>): Promise<unknown> {
  let captured: unknown
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    captured = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined
    void input
    return Promise.resolve(new Response(JSON.stringify({ ok: true, value: { job: {} } }), { status: 200 }))
  })
  await send(new ReaderApi())
  return captured
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('/ask/start payload', () => {
  const owner: AskJobOwner = { tab: 'ask', threadId: 't1', answerTurnId: 'a1' }

  it('accepts exactly what the client sends for a question', async () => {
    const body = await captureBody((api) => api.startAskJob({
      cwd: '/ws',
      pdf: 'paper.pdf',
      owner,
      request: {
        provider: 'ustc',
        model: 'deepseek-flash',
        mode: 'question',
        text: '1Shanghai Innovation Institute; 2Agibot.',
        targetLang: 'zh',
        question: '这是什么单位',
        scope: 'selection',
        history: [{ role: 'user', content: 'earlier' }],
      },
    }))
    const parsed = parseAskStart(body)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.error.message)
    // The nested generation parameters must survive, or the run is refused.
    expect(parsed.value.request.provider).toBe('ustc')
    expect(parsed.value.request.model).toBe('deepseek-flash')
    expect(parsed.value.request.mode).toBe('question')
    expect(parsed.value.request.text).toBe('1Shanghai Innovation Institute; 2Agibot.')
    expect(parsed.value.request.question).toBe('这是什么单位')
    expect(parsed.value.request.scope).toBe('selection')
    expect(parsed.value.request.history).toEqual([{ role: 'user', content: 'earlier' }])
    expect(parsed.value.cwd).toBe('/ws')
    expect(parsed.value.pdf).toBe('paper.pdf')
    expect(parsed.value.owner).toEqual(owner)
  })

  it('accepts a single-shot (template) run', async () => {
    const body = await captureBody((api) => api.startAskJob({
      cwd: '/ws',
      pdf: 'paper.pdf',
      owner: { tab: 'single', kind: 'template' },
      request: { provider: 'ustc', model: 'deepseek-flash', mode: 'template', text: 'body', template: 'method', scope: 'full' },
    }))
    const parsed = parseAskStart(body)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.error.message)
    expect(parsed.value.owner).toEqual({ tab: 'single', kind: 'template' })
    expect(parsed.value.request.template).toBe('method')
  })

  it('still refuses a payload that is missing the generation itself', () => {
    expect(parseAskStart({ cwd: '/ws', pdf: 'paper.pdf', owner: { tab: 'ask', threadId: 't', answerTurnId: 'a' } }).ok).toBe(false)
    // A template run without a template key is a real error, not a shape one.
    expect(parseAskStart({
      cwd: '/ws',
      pdf: 'paper.pdf',
      owner: { tab: 'ask', threadId: 't', answerTurnId: 'a' },
      request: { provider: 'ustc', model: 'm', mode: 'template', text: 'body' },
    }).ok).toBe(false)
    expect(parseAskStart(null).ok).toBe(false)
  })

  it('refuses an owner it cannot schedule', () => {
    expect(parseAskStart({
      cwd: '/ws',
      pdf: 'paper.pdf',
      owner: { tab: 'ask' },
      request: { provider: 'ustc', model: 'm', mode: 'question', text: 'x' },
    }).ok).toBe(false)
    expect(parseAskStart({
      cwd: '/ws',
      pdf: 'paper.pdf',
      owner: { tab: 'single', kind: 'nonsense' },
      request: { provider: 'ustc', model: 'm', mode: 'translate', text: 'x' },
    }).ok).toBe(false)
  })
})

describe('the rest of the ask-job wire', () => {
  it('nests nothing the routes read at the top level', async () => {
    // Each of these routes reads one flat field; a client-side rename would
    // otherwise surface as "malformed request" at runtime only.
    // The stream call is an async generator: pull once so its fetch runs.
    expect(await captureBody((api) => api.streamAskJob('job1')[Symbol.asyncIterator]().next())).toEqual({ jobId: 'job1' })
    expect(await captureBody((api) => api.listAskJobs('/ws'))).toEqual({ cwd: '/ws' })
    expect(await captureBody((api) => api.stopAskJob('job1'))).toEqual({ jobId: 'job1' })
  })
})

describe('/summarize/start payload', () => {
  it('accepts exactly what the client sends (flat, host builds the prompt)', async () => {
    const body = await captureBody((api) => api.startSummarizeJob({
      cwd: '/ws',
      pdf: 'paper.pdf',
      provider: 'ustc',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    }))
    const parsed = parseSummarizeStart(body)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.error.message)
    expect(parsed.value).toEqual({
      cwd: '/ws',
      pdf: 'paper.pdf',
      provider: 'ustc',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    })
  })

  it('omits an absent reasoning effort instead of forwarding an empty string', () => {
    const parsed = parseSummarizeStart({ cwd: '/ws', pdf: 'p.pdf', provider: 'ustc', model: 'm' })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect('reasoningEffort' in parsed.value).toBe(false)
  })
})

/**
 * SSE keep-alive classification (2026-10-26 regression).
 *
 * When the `reasoning` frame type was added, the /ask/stream route still
 * treated every frame outside {text, delta, note} as terminal — so the very
 * first thinking chunk closed the SSE connection. The host job ran on and
 * finished, but the panel stayed `running` and showed "已输出 4 字思考，28 秒"
 * (the first thinking chunk is typically exactly 4 chars, e.g. "我们需要")
 * with the clock ticking forever. These cases pin the allow-list.
 */
describe('isAskJobProgressFrame', () => {
  it('keeps the stream open for every progress frame kind', () => {
    expect(isAskJobProgressFrame('text')).toBe(true)
    expect(isAskJobProgressFrame('delta')).toBe(true)
    // The regression: reasoning IS progress, not terminal.
    expect(isAskJobProgressFrame('reasoning')).toBe(true)
    expect(isAskJobProgressFrame('note')).toBe(true)
  })

  it('ends the stream on terminal frames', () => {
    expect(isAskJobProgressFrame('done')).toBe(false)
    expect(isAskJobProgressFrame('error')).toBe(false)
    expect(isAskJobProgressFrame('stopped')).toBe(false)
  })

  it('ends the stream on an unknown kind (fail closed for new frames)', () => {
    expect(isAskJobProgressFrame('tool-call')).toBe(false)
  })
})
