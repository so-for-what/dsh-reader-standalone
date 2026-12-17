/**
 * “Find papers” panel flow: mounts the REAL RecommendPanel in jsdom and drives
 * it the way a user would, to pin the three behaviours this change introduced.
 *
 * 1. **Session parking.** Several searches stay side by side: each keeps its own
 *    query/config, and switching never writes one session's text into another
 *    (the classic “draft state vs. active record” ownership bug).
 * 2. **Ownership across a switch.** A search that is still streaming keeps
 *    filing into the session that started it, even after the user has moved on
 *    to a different session.
 * 3. **Stop → Regenerate.** Stopping a stalled run leaves the session in a
 *    `stopped` state with a 重新生成 button that re-runs the same search.
 *
 * The fetch layer is stubbed (models + the recommend SSE stream) so no network
 * or model quota is involved.
 * @module dsh-reader/tests/recommend-panel-flow
 */

// @vitest-environment jsdom
import { act } from 'react-dom/test-utils'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RecommendPanel } from '../src/client/components/RecommendPanel.tsx'
import { recommendRunner } from '../src/client/recommend-runner.ts'
import type { LibraryStore } from '../src/client/store.ts'

const ROOT = '/ws'

// React 18 needs this flag for `act` outside a testing-library setup; without it
// every update logs "not configured to support act(...)".
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A minimal LibraryStore stand-in (only root + openPdf are touched). */
function fakeStore(root = ROOT): LibraryStore {
  const snapshot = { root, selected: null, entries: [], loading: false }
  return {
    getSnapshot: () => snapshot as never,
    subscribe: () => () => {},
    openPdf: () => {},
  } as unknown as LibraryStore
}

const MODELS = [
  { provider: 'ustc', id: 'deepseek-flash', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } },
  { provider: 'deepseek-official', id: 'deepseek-flash' },
]

/**
 * Build one host job event as an SSE frame.
 *
 * A background job's `data` is the WHOLE event object (the host writes
 * `event: <kind>` + the serialized `RecommendJobEvent`, sequence number
 * included) — unlike the legacy one-shot stream, whose `data` was the bare
 * payload. Getting this wrong silently drops every frame on the client.
 */
function jobFrame(event: { seq: number; kind: string } & Record<string, unknown>): string {
  return `event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`
}

/** One `result` event carrying a full round result. */
function resultEvent(seq: number, title: string, id: string): { seq: number; kind: string } & Record<string, unknown> {
  return {
    seq,
    kind: 'result',
    result: {
      query: 'q',
      phrases: ['tactile simulation'],
      scanned: 3,
      droppedLowScore: 1,
      failedSources: [],
      rounds: 1,
      candidates: [{
        id,
        source: 'arxiv',
        title,
        authors: 'A',
        published: '2026',
        url: 'u',
        pdfUrl: 'p',
        reason: '做的是仿真到真机的迁移，正对你的仿真需求；但不涉及数据生成。',
        score: 88,
        verdict: 'high',
        summary: '提出把触觉仿真数据迁移到真实传感器的方法，在灵巧操作任务上提升成功率。',
        abstract: 'We present a tactile simulation pipeline that transfers simulated contact data to a real sensor.',
      }],
    },
  }
}

/** One background job the stub host is “running”. */
interface JobStub {
  id: string
  kind: 'search' | 'download'
  /** The /recommend/start body (provider / model / effort / config). */
  body: string
  sessionId: string
  query: string
  /** Push one event; a terminal event also closes the stream. */
  emit: (event: { seq?: number; kind: string } & Record<string, unknown>) => void
  hadResult: boolean
  status: string
  summary: () => Record<string, unknown>
}

interface FetchStub {
  /** Background jobs started by the panel, in call order. */
  jobs: JobStub[]
  calls: string[]
  /** Job ids the client asked the host to stop. */
  stopped: string[]
}

/**
 * Stub the host endpoints the panel touches, job-shaped: `/recommend/start`
 * answers with a job id at once and `/recommend/stream` is a live SSE stream the
 * test drives frame by frame (via `emit`), so a run can be left mid-flight,
 * abandoned by closing the panel, or resumed.
 */
function stubFetch(opts: { emptySeeds?: boolean; emptyModels?: boolean; locatePaper?: Record<string, unknown> | null } = {}): FetchStub {
  const state: FetchStub = { jobs: [], calls: [], stopped: [] }
  const json = (value: unknown): Response =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    state.calls.push(url)
    const body = typeof init?.body === 'string' ? init.body : '{}'
    if (url.includes('/dsh-reader/models')) return json(opts.emptyModels === true ? [] : MODELS)
    // Precise mode's (LLM-free) anchor lookup: answer “not found” so the panel
    // renders its target card without needing a network double.
    if (url.includes('/dsh-reader/recommend/locate')) return json({ paper: opts.locatePaper ?? null })
    if (url.includes('/dsh-reader/recommend/start')) {
      const record = JSON.parse(body) as { sessionId?: string; config?: { query?: string } }
      const job = createJobStub(`job${state.jobs.length + 1}`, 'search', body, record, state.jobs.length)
      state.jobs.push(job)
      return json({ job: job.summary() })
    }
    if (url.includes('/dsh-reader/recommend/download/start')) {
      const record = JSON.parse(body) as { sessionId?: string; papers?: Array<{ id: string; title: string }> }
      const job = createJobStub(`job${state.jobs.length + 1}`, 'download', body, {
        sessionId: record.sessionId,
        config: { query: record.papers?.[0]?.title ?? '' },
      }, state.jobs.length)
      state.jobs.push(job)
      return json({ job: job.summary() })
    }
    if (url.includes('/dsh-reader/recommend/stream')) {
      const jobId = (JSON.parse(body) as { jobId?: string }).jobId ?? ''
      const job = state.jobs.find((item) => item.id === jobId)
      if (job === undefined) return new Response('unknown job', { status: 404 })
      return new Response(job.attach(init?.signal ?? undefined), { headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.includes('/dsh-reader/recommend/seeds')) {
      if (opts.emptySeeds === true) return json({ seeds: [] })
      return json({ seeds: [
        { rel: 'a-2607.11111.pdf', title: 'GelStereo Fingertip Sensor', status: 'done', starred: false, updatedAt: 2 },
        { rel: 'b-2607.22222.pdf', title: 'TacForeSight World Model', status: 'reading', starred: false, updatedAt: 1 },
      ] })
    }
    if (url.includes('/dsh-reader/recommend/jobs')) {
      return json({ jobs: state.jobs.map((job) => job.summary()) })
    }
    if (url.includes('/dsh-reader/recommend/stop')) {
      const jobId = (JSON.parse(body) as { jobId?: string }).jobId ?? ''
      state.stopped.push(jobId)
      const job = state.jobs.find((item) => item.id === jobId)
      job?.emit({ kind: 'stopped' })
      return json({ stopped: job !== undefined })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as unknown as typeof fetch
  return state
}

/**
 * One stub host job.
 *
 * It keeps the WHOLE event log (`frames`) plus a set of live subscribers, and
 * that is not incidental detail: a real job is independent of who is watching.
 * A detached subscriber must not end the job — modelling it the other way was
 * exactly the behaviour this feature removes.
 */
function createJobStub(
  id: string,
  kind: 'search' | 'download',
  body: string,
  request: { sessionId?: string; config?: { query?: string } },
  /** Creation order → a realistic startedAt, so “newest first” means something. */
  order = 0,
): JobStub {
  const encoder = new TextEncoder()
  const frames: string[] = []
  const subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const seq = { value: 0 }
  const itemIds: string[] = []
  let finished = false
  const job: JobStub = {
    id,
    kind,
    body,
    sessionId: request.sessionId ?? '',
    query: request.config?.query ?? '',
    hadResult: false,
    status: 'running',
    emit: (event) => {
      if (finished) return
      seq.value = typeof event.seq === 'number' ? event.seq : seq.value + 1
      const frame = jobFrame({ ...event, seq: seq.value })
      frames.push(frame)
      for (const subscriber of subscribers) subscriber.enqueue(encoder.encode(frame))
      if (event.kind === 'result') {
        job.hadResult = true
        job.status = 'done'
      }
      if (event.kind === 'item') itemIds.push((event.item as { id: string }).id)
      if (event.kind === 'error') job.status = 'error'
      if (event.kind === 'stopped') job.status = 'stopped'
      if (event.kind === 'done') job.status = 'done'
      // A TERMINAL event ends every subscription; the log stays parked for the
      // next subscriber (the host does the same with its job record). An `item`
      // is a mid-run result and must NOT close the stream — a download batch
      // reports one item per paper and then keeps going.
      if (event.kind !== 'progress' && event.kind !== 'item') {
        finished = true
        for (const subscriber of subscribers) {
          try { subscriber.close() } catch { /* already closed */ }
        }
        subscribers.clear()
      }
    },
    summary: () => ({
      id: job.id,
      kind: job.kind,
      cwd: ROOT,
      sessionId: job.sessionId,
      query: job.query,
      itemIds: [...itemIds],
      status: job.status,
      startedAt: order,
      updatedAt: order,
      progress: null,
      error: null,
      hasResult: job.hadResult,
      lastSeq: seq.value,
    }),
    attach: (signal?: AbortSignal) => new ReadableStream<Uint8Array>({
      start: (streamController) => {
        for (const frame of frames) streamController.enqueue(encoder.encode(frame))
        if (finished) {
          streamController.close()
          return
        }
        subscribers.add(streamController)
        signal?.addEventListener('abort', () => {
          // Detaching a subscriber only drops that subscriber.
          subscribers.delete(streamController)
          try { streamController.error(new DOMException('aborted', 'AbortError')) } catch { /* already closed */ }
        })
      },
    }),
  }
  return job
}

function mount(workspaceRoot = ROOT): { root: Root; el: HTMLElement } {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  act(() => { root.render(<RecommendPanel store={fakeStore(workspaceRoot)} onClose={() => {}} />) })
  return { root, el }
}

/**
 * Mount a panel whose `seed` prop can be changed in place — the shape a second
 * “find similar” / “加入找文章” produces while the panel is already open.
 */
function mountSeeded(initial?: { title: string; mode?: 'search' | 'precise'; token?: number }): {
  root: Root
  el: HTMLElement
  reseed: (seed: { title: string; mode?: 'search' | 'precise'; token?: number }) => void
} {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  const render = (seed: typeof initial): void => {
    act(() => { root.render(<RecommendPanel store={fakeStore()} onClose={() => {}} seed={seed} />) })
  }
  render(initial)
  return { root, el, reseed: render }
}

/** Let promises + effects settle (the session save is debounced 400ms). */
async function settle(waitMs = 20): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => window.setTimeout(resolve, waitMs))
    await Promise.resolve()
  })
}

/**
 * The ranked-search query box.
 *
 * Selected by its own marker rather than “the first textarea”: the panel now
 * hosts a second textarea (the clue lookup), and positional selection silently
 * started typing into the wrong box — every assertion downstream then failed
 * for a reason that had nothing to do with what it was testing.
 */
const queryBox = (el: HTMLElement): HTMLTextAreaElement =>
  el.querySelector('[data-recommend-query]') as HTMLTextAreaElement
const buttons = (el: HTMLElement): HTMLButtonElement[] => [...el.querySelectorAll('button')] as HTMLButtonElement[]
const buttonByText = (el: HTMLElement, text: string): HTMLButtonElement | undefined =>
  buttons(el).find((button) => button.textContent?.includes(text))
const sessionSelect = (el: HTMLElement): HTMLSelectElement =>
  [...el.querySelectorAll('select')].find((select) => [...select.options].some((option) => option.textContent?.includes('篇'))) as HTMLSelectElement

/** The checkbox inside the `<label>` whose text contains `text`. */
const checkByLabel = (el: HTMLElement, text: string): HTMLInputElement | undefined =>
  [...el.querySelectorAll('label')]
    .filter((label) => label.textContent?.includes(text) === true)
    .map((label) => label.querySelector('input[type="checkbox"]'))
    .find((input): input is HTMLInputElement => input !== null && input !== undefined)

/** Type into a controlled input/textarea the React way. */
function type(el: HTMLElement, textarea: HTMLTextAreaElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(textarea, value)
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
    void el
  })
}

/** Pick a session by the title shown in its option row. */
function selectSession(el: HTMLElement, titleFragment: string): void {
  const select = sessionSelect(el)
  const option = [...select.options].find((item) => item.textContent?.includes(titleFragment))
  expect(option, `session option containing ${titleFragment}`).toBeDefined()
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
    setter?.call(select, option!.value)
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

let mounted: { root: Root; el: HTMLElement } | null = null

beforeEach(() => { window.localStorage.clear() })
afterEach(() => {
  if (mounted !== null) {
    act(() => { mounted!.root.unmount() })
    mounted.el.remove()
    mounted = null
  }
  // The runner is a module singleton on purpose, so tests must detach it
  // explicitly — otherwise one test's subscription keeps filing into the next.
  recommendRunner.detachAll()
  vi.restoreAllMocks()
})

/** Close the panel the way the user does (Esc / another reader view). */
function unmountPanel(h: { root: Root; el: HTMLElement }): void {
  act(() => { h.root.unmount() })
  h.el.remove()
  mounted = null
}

describe('a background run outlives its panel', () => {
  /**
   * The bug this whole feature exists for: closing the panel used to abort the
   * search inside the host, so the candidates that arrived afterwards were lost.
   * Now the panel is only a viewer — unmounting it must not touch the run.
   */
  it('keeps streaming with the panel closed, and shows the result on reopen', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '后台跑完的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    expect(fetchStub.jobs).toHaveLength(1)

    // The user closes the panel while the search is still going.
    unmountPanel(h)
    await settle()
    // Nothing was asked to stop: the host-side run is untouched.
    expect(fetchStub.stopped).toHaveLength(0)

    // The search finishes with no panel mounted at all.
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '后台跑出来的结果', 'bg1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()

    // The runner filed it straight into the parked-session store.
    expect(window.localStorage.getItem('dsh.reader.recommendSessions')).toContain('后台跑出来的结果')

    const again = mount(); mounted = again
    await settle()
    expect(again.el.textContent).toContain('后台跑出来的结果')
  })

  /**
   * A reload throws the whole JS context away (the runner's subscription with
   * it) while the host keeps searching. Re-opening must find that run again —
   * `resume()` lists the workspace's jobs and replays the one that finished
   * while nobody was watching.
   */
  it('re-attaches to a run that finished while the page was gone', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '刷新前的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()

    // Reload: panel gone AND subscriber gone (the job itself is not stopped).
    unmountPanel(h)
    recommendRunner.detachAll()

    // The host finishes the run with nobody listening.
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '无人接收也跑完的结果', 'rl1'))
      await Promise.resolve()
      await Promise.resolve()
    })

    const again = mount(); mounted = again
    await settle(60)
    expect(again.el.textContent).toContain('无人接收也跑完的结果')
  })
})

describe('parking several searches', () => {
  it('keeps each session’s own query across switches', async () => {
    const h = mount(); mounted = h
    await settle()

    // Session 1: type a need.
    type(h.el, queryBox(h.el), '关于力触数据的仿真')
    await settle()
    expect(queryBox(h.el).value).toBe('关于力触数据的仿真')

    // New search → a second, empty session.
    act(() => { buttonByText(h.el, '新建搜索')!.click() })
    await settle()
    expect(queryBox(h.el).value).toBe('')
    expect(sessionSelect(h.el).options.length).toBe(2)

    type(h.el, queryBox(h.el), '多模态融合综述')
    await settle()

    // Back to the first one: its text is intact, not overwritten by session 2.
    selectSession(h.el, '关于力触数据的仿真')
    await settle()
    expect(queryBox(h.el).value).toBe('关于力触数据的仿真')

    selectSession(h.el, '多模态融合综述')
    await settle()
    expect(queryBox(h.el).value).toBe('多模态融合综述')
  })

  it('restores the parked sessions from localStorage on reopen', async () => {
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '触觉仿真')
    // The session save is debounced, so wait past the window before asserting.
    await settle(500)
    expect(window.localStorage.getItem('dsh.reader.recommendSessions')).toContain('触觉仿真')

    act(() => { h.root.unmount() })
    h.el.remove()
    const again = mount(); mounted = again
    await settle()
    expect(queryBox(again.el).value).toBe('触觉仿真')
  })
})

describe('a run files into the session that started it', () => {
  it('keeps session A’s result after switching to B mid-run', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '会话甲的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    expect(fetchStub.jobs).toHaveLength(1)

    // The user opens a second session while A is still streaming.
    act(() => { buttonByText(h.el, '新建搜索')!.click() })
    await settle()
    type(h.el, queryBox(h.el), '会话乙的检索')
    await settle()

    // A's stream finishes now — its result must land in A, not in B.
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '触觉仿真综述', '2607.1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()

    // B is untouched.
    expect(h.el.textContent).not.toContain('触觉仿真综述')

    selectSession(h.el, '会话甲的检索')
    await settle()
    expect(h.el.textContent).toContain('触觉仿真综述')
  })
})

describe('result cards explain every candidate', () => {
  /** Run one search to completion and return the mounted panel. */
  async function searchOnce(): Promise<{ root: Root; el: HTMLElement }> {
    const fetchStub = stubFetch()
    const h = mount()
    await settle()
    type(h.el, queryBox(h.el), '力触数据仿真')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '触觉仿真综述', '2607.9'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    return h
  }

  it('shows the fit verdict, the overview and the fit explanation', async () => {
    const h = await searchOnce(); mounted = h
    expect(h.el.textContent).toContain('高度符合')
    expect(h.el.textContent).toContain('论文简介')
    expect(h.el.textContent).toContain('把触觉仿真数据迁移到真实传感器')
    expect(h.el.textContent).toContain('契合度说明')
    expect(h.el.textContent).toContain('但不涉及数据生成')
    // The original abstract stays collapsed until asked for.
    expect(h.el.textContent).not.toContain('We present a tactile simulation pipeline')
  })

  it('warns honestly when a batch of candidates never got scored', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '力触数据仿真')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit({
        seq: 1,
        kind: 'result',
        result: {
          query: 'q',
          phrases: ['tactile simulation'],
          scanned: 40,
          droppedLowScore: 32,
          failedSources: [],
          unscored: 5,
          rounds: 1,
          candidates: [],
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    // A dead batch is reported, not dressed up as a recommendation.
    expect(h.el.textContent).toContain('有 5 篇未拿到模型评分')
  })

  it('reveals the original abstract on demand, and checking a card opens it too', async () => {
    const h = await searchOnce(); mounted = h
    const abstractText = 'We present a tactile simulation pipeline'
    expect(h.el.textContent).not.toContain(abstractText)

    // Checking = "I'm interested" → the card opens itself. (The result list
    // renders last, so the candidate checkbox is the final one on the page —
    // the config area's source toggles come before it.)
    const boxes = [...h.el.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[]
    const candidateBox = boxes[boxes.length - 1]!
    act(() => { candidateBox.click() })
    await settle()
    expect(h.el.textContent).toContain(abstractText)

    // Unchecking puts it back, and the explicit toggle still works either way.
    act(() => { candidateBox.click() })
    await settle()
    expect(h.el.textContent).not.toContain(abstractText)

    act(() => { buttonByText(h.el, '原文摘要')!.click() })
    await settle()
    expect(h.el.textContent).toContain(abstractText)
    act(() => { buttonByText(h.el, '收起摘要')!.click() })
    await settle()
    expect(h.el.textContent).not.toContain(abstractText)
  })
})

describe('stop and regenerate', () => {
  it('stops a stalled run and offers 重新生成 for the same search', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '卡住的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    expect(buttonByText(h.el, '停止')).toBeDefined()
    // 重新生成 only appears once an attempt exists.
    expect(buttonByText(h.el, '重新生成')).toBeUndefined()

    act(() => { buttonByText(h.el, '停止')!.click() })
    await settle()
    expect(h.el.textContent).toContain('已停止')
    expect(buttonByText(h.el, '搜索候选')).toBeDefined()
    expect(buttonByText(h.el, '停止')).toBeUndefined()

    // Regenerate re-runs the very same request.
    act(() => { buttonByText(h.el, '重新生成')!.click() })
    await settle()
    expect(fetchStub.jobs).toHaveLength(2)

    // And it can still finish normally.
    await act(async () => {
      fetchStub.jobs[1]!.emit(resultEvent(1, '补跑结果', '2607.2'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    expect(h.el.textContent).toContain('补跑结果')
  })

  it('carries the picked model + thinking intensity into the request', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    // Two providers expose the same bare id on purpose: the pick must resolve
    // to the exact provider, and the effort must ride along. The model pick is
    // a coupled pair — a provider select first, then the model select listing
    // only that provider's routes.
    const modelSelect = [...h.el.querySelectorAll('select')].find((select) =>
      [...select.options].some((option) => option.textContent?.includes('deepseek-flash')))!
    const providerSelect = [...h.el.querySelectorAll('select')].find((select) =>
      [...select.options].some((option) => option.value === 'ustc' && option.textContent === 'ustc'))!
    // The model menu lists ONLY the provider currently shown, no optgroups —
    // that is the whole point of the coupled pair. The default provider owns
    // deepseek-flash, so deepseek-official's twin must NOT be offered here.
    expect(modelSelect.querySelectorAll('optgroup')).toHaveLength(0)
    expect([...modelSelect.options].every((option) => option.value.startsWith(`${providerSelect.value}\u0000`))).toBe(true)
    expect([...modelSelect.options].map((option) => option.value)).toEqual(['ustc\u0000deepseek-flash'])

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
      // Switching the provider select alone must land on that provider's
      // first model (the coupled resolution underwrites the two-select UI).
      setter?.call(providerSelect, 'ustc')
      providerSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await settle()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
      // ustc's deepseek-flash declares an effort menu → the picker is offered.
      setter?.call(modelSelect, 'ustc\u0000deepseek-flash')
      modelSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await settle()

    const effortSelect = [...h.el.querySelectorAll('select')].find((select) =>
      [...select.options].some((option) => option.textContent === '高'))!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
      setter?.call(effortSelect, 'high')
      effortSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await settle()

    type(h.el, queryBox(h.el), '触觉表征学习')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()

    const body = JSON.parse(fetchStub.jobs[0]!.body) as Record<string, unknown>
    expect(body.provider).toBe('ustc')
    expect(body.model).toBe('deepseek-flash')
    expect(body.reasoningEffort).toBe('high')
  })
})

describe('two searches can run at the same time', () => {
  it('starts a second session’s search while the first is still running', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    // Session A starts a long search.
    type(h.el, queryBox(h.el), '会话甲的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    expect(fetchStub.jobs).toHaveLength(1)

    // The user parks it and starts a second one.
    act(() => { buttonByText(h.el, '新建搜索')!.click() })
    await settle()
    type(h.el, queryBox(h.el), '会话乙的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()

    expect(fetchStub.jobs).toHaveLength(2)
    // A must not have been stopped to make room for B.
    expect(fetchStub.stopped).toHaveLength(0)
  })
})

describe('several searches run side by side', () => {
  /**
   * The panel used to keep ONE `runningId`, so starting a second session's
   * search made the first look stopped (no progress, no stop button) while its
   * host job kept running — reported as “only one search can run at a time”.
   * Running state must be per session.
   */
  it('shows every running session as running, whichever one is in view', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '会话甲的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()

    act(() => { buttonByText(h.el, '新建搜索')!.click() })
    await settle()
    type(h.el, queryBox(h.el), '会话乙的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    expect(fetchStub.jobs).toHaveLength(2)
    // Starting B must not stop A.
    expect(fetchStub.stopped).toHaveLength(0)
    // B is in view and running.
    expect(buttonByText(h.el, '停止')).toBeDefined()

    // Switching back to A: still running, still stoppable.
    selectSession(h.el, '会话甲的检索')
    await settle()
    expect(buttonByText(h.el, '停止'), 'A should still offer 停止').toBeDefined()

    // The dropdown marks both as running.
    const options = [...sessionSelect(h.el).options].map((option) => option.textContent ?? '')
    expect(options.filter((text) => text.includes('进行中'))).toHaveLength(2)
  })

  it('files each session’s result into its own record', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '会话甲的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    act(() => { buttonByText(h.el, '新建搜索')!.click() })
    await settle()
    type(h.el, queryBox(h.el), '会话乙的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()

    // B finishes first, then A.
    await act(async () => {
      fetchStub.jobs[1]!.emit(resultEvent(1, '乙的结果', 'b1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '甲的结果', 'a1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()

    expect(h.el.textContent).toContain('乙的结果')
    selectSession(h.el, '会话甲的检索')
    await settle()
    expect(h.el.textContent).toContain('甲的结果')
    expect(h.el.textContent).not.toContain('乙的结果')
  })

  it('re-attaches to every running session after a reload', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '会话甲的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    act(() => { buttonByText(h.el, '新建搜索')!.click() })
    await settle()
    type(h.el, queryBox(h.el), '会话乙的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()

    // Reload: the panel and every subscription go away, the jobs do not.
    unmountPanel(h)
    recommendRunner.detachAll()

    const again = mount(); mounted = again
    await settle(60)
    // Both are back: switching between them keeps showing a stop button.
    expect(buttonByText(again.el, '停止')).toBeDefined()
    selectSession(again.el, '会话甲的检索')
    await settle()
    expect(buttonByText(again.el, '停止')).toBeDefined()
  })
})

describe('downloads run per paper, in the background', () => {
  /** One item event of a download batch (the host reports each paper). */
  const itemEvent = (seq: number, id: string, path: string) =>
    ({ seq, kind: 'item', item: { id, downloadedPath: path, skippedReason: null } })

  /** Search once so the panel has candidate cards to download from. */
  async function searchOnceWithTwo(): Promise<{ root: Root; el: HTMLElement; jobs: JobStub[] }> {
    const fetchStub = stubFetch()
    const h = mount()
    await settle()
    type(h.el, queryBox(h.el), '可下载的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit({
        seq: 1,
        kind: 'result',
        result: {
          query: 'q',
          phrases: ['tactile'],
          scanned: 2,
          droppedLowScore: 0,
          failedSources: [],
          rounds: 1,
          candidates: [
            { id: 'p1', source: 'arxiv', title: '论文甲', authors: 'A', published: '2026', url: 'u1', pdfUrl: 'f1', reason: 'r', score: 90, verdict: 'high' },
            { id: 'p2', source: 'arxiv', title: '论文乙', authors: 'B', published: '2026', url: 'u2', pdfUrl: 'f2', reason: 'r', score: 80, verdict: 'medium' },
          ],
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    return { ...h, jobs: fetchStub.jobs }
  }

  /** The per-candidate download buttons (exact text; “下载所选” is the batch one). */
  const downloadButtons = (el: HTMLElement): HTMLButtonElement[] =>
    buttons(el).filter((button) => button.textContent?.trim() === '下载')

  /**
   * The reported bug: one global `downloading` flag blocked every other card, so
   * a second paper could not be downloaded until the first finished.
   */
  it('lets a second paper download while the first is still going', async () => {
    const h = await searchOnceWithTwo(); mounted = h
    const [first, second] = downloadButtons(h.el)
    expect(first).toBeDefined()
    expect(second).toBeDefined()

    act(() => { first!.click() })
    await settle()
    // The second card must still be clickable — different paper, different file.
    expect(second!.disabled).toBe(false)
    act(() => { second!.click() })
    await settle()
    expect(h.jobs.filter((job) => job.kind === 'download')).toHaveLength(2)
  })

  it('files each paper’s outcome onto its own card', async () => {
    const h = await searchOnceWithTwo(); mounted = h
    const [first, second] = downloadButtons(h.el)
    act(() => { first!.click() })
    await settle()
    act(() => { second!.click() })
    await settle()
    const batches = h.jobs.filter((job) => job.kind === 'download')
    expect(batches).toHaveLength(2)

    // The first batch lands, the second is still fetching.
    await act(async () => {
      batches[0]!.emit(itemEvent(1, 'p1', 'tmp/论文甲-p1.pdf'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    expect(h.el.textContent).toContain('tmp/论文甲-p1.pdf')

    await act(async () => {
      batches[1]!.emit(itemEvent(1, 'p2', 'tmp/论文乙-p2.pdf'))
      batches[1]!.emit({ seq: 2, kind: 'done' })
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    expect(h.el.textContent).toContain('tmp/论文乙-p2.pdf')
  })

  /** A reload drops the subscription too, so only the host job can teach the
   *  re-opened panel which files landed while nobody was watching. */
  it('recovers a batch that finished while the page was gone', async () => {
    const h = await searchOnceWithTwo(); mounted = h
    const [first] = downloadButtons(h.el)
    act(() => { first!.click() })
    await settle()
    const batch = h.jobs.find((job) => job.kind === 'download')!

    unmountPanel(h)
    recommendRunner.detachAll()
    await act(async () => {
      batch.emit(itemEvent(1, 'p1', 'tmp/刷新期间-p1.pdf'))
      batch.emit({ seq: 2, kind: 'done' })
      await Promise.resolve()
      await Promise.resolve()
    })

    const again = mount(); mounted = again
    await settle(60)
    expect(again.el.textContent).toContain('tmp/刷新期间-p1.pdf')
  })

  it('stops a batch from the card that is downloading', async () => {
    const fetchStub = stubFetch()
    const h = mount()
    await settle()
    type(h.el, queryBox(h.el), '可停止的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit({
        seq: 1,
        kind: 'result',
        result: {
          query: 'q', phrases: [], scanned: 1, droppedLowScore: 0, failedSources: [], rounds: 1,
          candidates: [{ id: 'p1', source: 'arxiv', title: '论文甲', authors: 'A', published: '2026', url: 'u', pdfUrl: 'f', reason: 'r', score: 90 }],
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    act(() => { downloadButtons(h.el)[0]!.click() })
    await settle()
    const batch = fetchStub.jobs.find((job) => job.kind === 'download')!
    expect(buttonByText(h.el, '停止')).toBeDefined()

    act(() => { buttonByText(h.el, '停止')!.click() })
    await settle()
    // The host-side job is told to stop, and the card goes back to “下载”.
    expect(fetchStub.stopped).toContain(batch.id)
    expect(buttonByText(h.el, '下载')).toBeDefined()
  })

  it('keeps downloading with the panel closed and restores the result on reopen', async () => {
    const h = await searchOnceWithTwo(); mounted = h
    const [first] = downloadButtons(h.el)
    act(() => { first!.click() })
    await settle()
    const batch = h.jobs.find((job) => job.kind === 'download')!

    // The user closes the panel while the file is coming down.
    unmountPanel(h)
    await act(async () => {
      batch.emit(itemEvent(1, 'p1', 'tmp/后台下载-p1.pdf'))
      batch.emit({ seq: 2, kind: 'done' })
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    // The runner filed it into the parked-session store with no panel mounted.
    expect(window.localStorage.getItem('dsh.reader.recommendSessions')).toContain('tmp/后台下载-p1.pdf')

    const again = mount(); mounted = again
    await settle()
    // Re-run the search state from the store: the batch outcome is on its card.
    expect(again.el.textContent).toContain('tmp/后台下载-p1.pdf')
  })
})

describe('deleting a session also stops what it started', () => {
  /**
   * A deleted session used to leave its host job running: model quota kept
   * burning with no row to stop it from, and the toolbar counted a search the
   * user could no longer reach.
   */
  it('stops the background search and clears the running badge', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '删掉就该停')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    expect(recommendRunner.getSnapshot().count).toBe(1)

    act(() => { buttonByText(h.el, '删除此会话')!.click() })
    await settle()

    expect(fetchStub.stopped).toContain('job1')
    expect(recommendRunner.getSnapshot().count).toBe(0)
  })
})

describe('a download outcome survives a re-run', () => {
  /** Download state is keyed by candidate id, so wiping it on re-run only made
   *  already-saved cards flip back to a “下载” button for no reason. */
  it('keeps the saved path on a card that comes back in the next batch', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '下载状态要保留')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '同一篇论文', 'keep1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()

    act(() => { buttons(h.el).find((button) => button.textContent?.trim() === '下载')!.click() })
    await settle()
    const batch = fetchStub.jobs.find((job) => job.kind === 'download')!
    await act(async () => {
      batch.emit({ seq: 1, kind: 'item', item: { id: 'keep1', downloadedPath: 'tmp/keep-keep1.pdf', skippedReason: null } })
      batch.emit({ seq: 2, kind: 'done' })
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    expect(h.el.textContent).toContain('tmp/keep-keep1.pdf')

    // Another batch returns the same paper: the card must still say “已存入”.
    act(() => { buttonByText(h.el, '换一批')!.click() })
    await settle()
    const rerun = fetchStub.jobs.filter((job) => job.kind === 'search')[1]!
    await act(async () => {
      rerun.emit(resultEvent(1, '同一篇论文', 'keep1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    expect(h.el.textContent).toContain('tmp/keep-keep1.pdf')
  })
})

describe('precise mode belongs to the session that was seeded', () => {
  /**
   * The seeded mode used to live in a component-level ref read by `runSearch`, so
   * a NEW session created inside the same panel inherited it: the panel kept
   * showing the previous paper's target card and sent that session's query as a
   * verbatim anchor title with `maxRounds: 1` and no translation.
   */
  it('falls back to a normal search for a session created in the same panel', async () => {
    const fetchStub = stubFetch()
    const h = mountSeeded({ title: 'A Cited Paper Title', mode: 'precise', token: 1 })
    mounted = h
    await settle(60)
    // The seeded session is precise: its target card is on screen.
    expect(h.el.textContent).toContain('第一步 · 定位原文')

    // A new search in the same panel must NOT be precise any more.
    act(() => { buttonByText(h.el, '新建搜索')!.click() })
    await settle(60)
    expect(h.el.textContent).not.toContain('第一步 · 定位原文')

    type(h.el, queryBox(h.el), '触觉表征学习')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    const started = fetchStub.jobs.find((job) => job.kind === 'search')!
    const config = (JSON.parse(started.body) as { config: { mode?: string; maxRounds?: number; autoTranslate?: boolean } }).config
    expect(config.mode).toBeUndefined()
    expect(config.maxRounds).toBeUndefined()
    expect(config.autoTranslate).toBe(true)
  })
})

describe('a seeded auto-run is consumed exactly once', () => {
  /**
   * A seed that could not run (another search was in the background) stayed
   * armed, and fired the moment that background count returned to zero — wiping
   * the results on screen and spending quota again.
   */
  it('does not fire a late run when the background count later drops to zero', async () => {
    const fetchStub = stubFetch()
    const first = mount(); mounted = first
    await settle()
    type(first.el, queryBox(first.el), '别的会话在后台跑')
    await settle()
    act(() => { buttonByText(first.el, '搜索候选')!.click() })
    await settle()
    expect(recommendRunner.getSnapshot().count).toBe(1)
    unmountPanel(first)

    // A seeded panel opens while that search is still going: its auto-run is
    // skipped, and must stay skipped.
    const seeded = mountSeeded({ title: 'Seeded Query', mode: 'search', token: 1 })
    mounted = seeded
    await settle(60)
    const jobsBefore = fetchStub.jobs.length

    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '后台跑完的结果', 'bg1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle(60)
    expect(fetchStub.jobs.length).toBe(jobsBefore)
  })
})

describe('an in-flight download is scoped to its own session', () => {
  /** Candidate ids are arXiv ids shared by every session, so a session-blind
   *  key lit up (and could stop) an identical card in a different session. */
  it('does not mark the same paper as downloading in another session', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '会话甲')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '共享论文', 'shared1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    act(() => { buttons(h.el).find((button) => button.textContent?.trim() === '下载')!.click() })
    await settle()
    // “下载中…” is a status span inside the card, not a button.
    expect(h.el.textContent).toContain('下载中…')

    // A second session surfaces the SAME paper (same id) — its own card must not
    // claim that paper is downloading.
    act(() => { buttonByText(h.el, '新建搜索')!.click() })
    await settle()
    type(h.el, queryBox(h.el), '会话乙')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    const second = fetchStub.jobs.filter((job) => job.kind === 'search')[1]!
    await act(async () => {
      second.emit(resultEvent(1, '共享论文', 'shared1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()

    expect(h.el.textContent).not.toContain('下载中…')
    expect(buttons(h.el).filter((button) => button.textContent?.trim() === '下载')).toHaveLength(1)
  })
})

describe('“不对口” hides a card and can be undone', () => {
  it('removes the card, offers a restore control, and brings it back', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()

    type(h.el, queryBox(h.el), '不对口的检索')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '不想要的论文', 'bad1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    expect(h.el.textContent).toContain('不想要的论文')

    act(() => { buttonByText(h.el, '不对口')!.click() })
    await settle()
    // The card is gone, the empty state explains why, and it is reversible.
    expect(h.el.textContent).not.toContain('不想要的论文')
    expect(h.el.textContent).toContain('恢复已忽略（1）')
    expect(h.el.textContent).toContain('都被标为「不对口」')

    act(() => { buttonByText(h.el, '恢复已忽略')!.click() })
    await settle()
    expect(h.el.textContent).toContain('不想要的论文')
    expect(h.el.textContent).not.toContain('恢复已忽略')
  })

  it('remembers the dismissal across a reload', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '刷新也不回来')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '被忽略的论文', 'gone1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    act(() => { buttonByText(h.el, '不对口')!.click() })
    await settle()

    unmountPanel(h)
    const again = mount(); mounted = again
    await settle(60)
    expect(again.el.textContent).not.toContain('被忽略的论文')
  })

  it('offers the export formats once a batch is on screen', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '导出')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '要导出的论文', 'exp1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    expect(buttonByText(h.el, '导出 Markdown')).toBeDefined()
    expect(buttonByText(h.el, '导出 CSV')).toBeDefined()
    expect(buttonByText(h.el, '导出 BibTeX')).toBeDefined()
  })
})

describe('the “after download” switches travel with the batch', () => {
  it('sends only the checked conveniences to the host', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '下载后处理')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '要归档的论文', 'aft1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()

    // The switches live in the advanced block.
    act(() => { buttonByText(h.el, '展开配置')!.click() })
    await settle()
    const backlog = checkByLabel(h.el, '标为待读')
    expect(backlog).toBeDefined()
    act(() => { backlog!.click() })
    await settle()

    act(() => { buttons(h.el).find((button) => button.textContent?.trim() === '下载')!.click() })
    await settle()
    const batch = fetchStub.jobs.find((job) => job.kind === 'download')!
    const body = JSON.parse(batch.body) as { after?: { backlog?: boolean; promote?: boolean } }
    expect(body.after).toEqual({ backlog: true })
  })

  it('sends no “after” at all when the switches are off', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '默认不后处理')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '普通论文', 'plain1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    act(() => { buttons(h.el).find((button) => button.textContent?.trim() === '下载')!.click() })
    await settle()
    const batch = fetchStub.jobs.find((job) => job.kind === 'download')!
    // The host skips its post-download hook entirely on an absent `after`.
    expect((JSON.parse(batch.body) as { after?: unknown }).after).toBeUndefined()
  })
})

describe('seeding a search with the papers already read', () => {
  it('fills the session from the workspace read list and sends it with the search', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '用已读论文找')
    await settle()

    act(() => { buttonByText(h.el, '用已读论文当种子')!.click() })
    await settle()
    expect(h.el.textContent).toContain('已用 2 篇已读论文')

    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    const body = JSON.parse(fetchStub.jobs[0]!.body) as { config: { seedTitles?: string[] } }
    expect(body.config.seedTitles).toEqual(['GelStereo Fingertip Sensor', 'TacForeSight World Model'])

    // Let the run finish so the footer goes back to its idle labels, then clear
    // the seeds: the next search must carry none at all.
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '第一篇结果', 'seed1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    act(() => { buttonByText(h.el, '清除')!.click() })
    await settle()
    expect(h.el.textContent).toContain('用已读论文当种子')
    act(() => { buttonByText(h.el, '换一批')!.click() })
    await settle()
    const second = JSON.parse(fetchStub.jobs.filter((job) => job.kind === 'search')[1]!.body) as { config: { seedTitles?: unknown } }
    expect(second.config.seedTitles).toBeUndefined()
  })

  it('says so when the workspace has nothing marked reading or finished', async () => {
    const fetchStub = stubFetch({ emptySeeds: true })
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '空种子')
    await settle()
    act(() => { buttonByText(h.el, '用已读论文当种子')!.click() })
    await settle()
    expect(h.el.textContent).toContain('还没有标记为')
    expect(fetchStub.jobs).toHaveLength(0)
  })
})

describe('“find similar” anchors on the paper, not on its keywords', () => {
  it('sends the located paper as similarTo and keeps the citation-aware source on', async () => {
    const fetchStub = stubFetch({
      locatePaper: {
        id: '2607.12345',
        source: 'arxiv',
        title: 'GelStereo: A Fingertip Visuotactile Sensor',
        authors: 'A',
        published: '2026-07-01',
        url: 'u',
        pdfUrl: 'p',
        reason: '',
        score: 0,
        abstract: 'A sensor.',
      },
    })
    const h = mountSeeded({ title: 'GelStereo: A Fingertip Visuotactile Sensor', mode: 'precise', token: 1 })
    mounted = h
    await settle(60)

    act(() => { buttonByText(h.el, '找同类')!.click() })
    await settle()
    const job = fetchStub.jobs.find((item) => item.kind === 'search')!
    const config = (JSON.parse(job.body) as { config: { similarTo?: { id: string }; sources?: string[] } }).config
    expect(config.similarTo?.id).toBe('2607.12345')
    expect(config.sources).toContain('semantic-scholar')
  })

  it('offers Semantic Scholar as a selectable source', async () => {
    const h = mount(); mounted = h
    await settle()
    expect(checkByLabel(h.el, 'Semantic Scholar')).toBeDefined()
  })
})

describe('a run button never fails silently', () => {
  /** A parked session that already ran, so “重新生成” is on screen. */
  const doneSession = (over: Record<string, unknown> = {}) => ({
    id: 's1',
    name: '',
    createdAt: 1,
    updatedAt: 2,
    query: '触觉表征学习',
    phrasesText: '',
    modelKey: '',
    effort: '',
    result: { candidates: [], phrases: [], scanned: 0, dropped: 0, failed: [], rounds: 1 },
    phase: 'done',
    error: null,
    seedTitles: [],
    selected: [],
    dismissed: [],
    statuses: {},
    ...over,
  })

  it('disables “重新生成” with a reason when no model is selected', async () => {
    stubFetch({ emptyModels: true })
    window.localStorage.setItem(
      'dsh.reader.recommendSessions',
      JSON.stringify({ sessions: [doneSession()], activeId: 's1' }),
    )
    const h = mount(); mounted = h
    await settle()
    const button = buttonByText(h.el, '重新生成')
    expect(button).toBeDefined()
    // Clickable-but-dead was the reported bug; a disabled button that says why is honest.
    expect(button!.disabled).toBe(true)
    expect(button!.title).toContain('先选一个模型')
  })

  it('says which precondition is missing instead of swallowing the click', async () => {
    const fetchStub = stubFetch()
    window.localStorage.setItem(
      'dsh.reader.recommendSessions',
      JSON.stringify({ sessions: [doneSession({ modelKey: 'ustc\u0000deepseek-flash' })], activeId: 's1' }),
    )
    // No workspace: this button stays enabled, so the click has to explain itself.
    const h = mount(''); mounted = h
    await settle()
    act(() => { buttonByText(h.el, '重新生成')!.click() })
    await settle()
    expect(h.el.textContent).toContain('先选择一个 workspace')
    expect(fetchStub.jobs).toHaveLength(0)
  })

  it('offers a retry when the model list came back empty', async () => {
    const fetchStub = stubFetch({ emptyModels: true })
    const h = mount(); mounted = h
    await settle()
    const before = fetchStub.calls.filter((url) => url.includes('/models')).length
    const retry = buttonByText(h.el, '重新加载模型')
    expect(retry).toBeDefined()
    act(() => { retry!.click() })
    await settle()
    // Without this the only way back from a blip was to close the whole panel.
    expect(fetchStub.calls.filter((url) => url.includes('/models')).length).toBe(before + 1)
  })

  it('still re-runs when everything is in place', async () => {
    const fetchStub = stubFetch()
    const h = mount(); mounted = h
    await settle()
    type(h.el, queryBox(h.el), '重跑一次')
    await settle()
    act(() => { buttonByText(h.el, '搜索候选')!.click() })
    await settle()
    await act(async () => {
      fetchStub.jobs[0]!.emit(resultEvent(1, '第一次结果', 'r1'))
      await Promise.resolve()
      await Promise.resolve()
    })
    await settle()
    act(() => { buttonByText(h.el, '重新生成')!.click() })
    await settle()
    expect(fetchStub.jobs.filter((job) => job.kind === 'search')).toHaveLength(2)
  })
})
