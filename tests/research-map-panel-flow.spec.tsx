/**
 * Research-map panel flow: mounts the REAL ResearchMapPanel in jsdom over a
 * stubbed fetch layer and pins the three behaviours that make 领域追溯 useful.
 *
 * 1. **The timeline joins two stores at render time.** Reading time lives in the
 *    readtime file and the rel→question mapping in the research map; the panel
 *    must show the joined numbers (a paper's minutes land on every anchor its
 *    questions hang under) without either store having been rewritten.
 * 2. **Cooldown vs active is derived, not stored.** A question whose linked
 *    papers have no reading time inside the window is "cooling"; one read today
 *    is "active". Nothing is persisted for this.
 * 3. **Untagged work is surfaced.** A paper with reading time but no tag shows
 *    up in the tagging worklist, which is the only way the map fills in.
 *
 * @module dsh-reader/tests/research-map-panel-flow
 */

// @vitest-environment jsdom
import { act } from 'react-dom/test-utils'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ResearchMapPanel } from '../src/client/components/ResearchMapPanel.tsx'
import { setLanguage } from '../src/client/locales.ts'
import type { LibraryStore } from '../src/client/store.ts'
import type { ResearchMapFile } from '../src/core/research-map.ts'

const ROOT = '/ws'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A minimal LibraryStore stand-in (only root + openPdf are touched). */
function fakeStore(): LibraryStore {
  const snapshot = { root: ROOT, selected: null, entries: [], loading: false }
  return {
    getSnapshot: () => snapshot as never,
    subscribe: () => () => {},
    openPdf: () => {},
  } as unknown as LibraryStore
}

/** Day keys relative to now, so the cooldown math is timezone-stable. */
function daysAgo(n: number): string {
  const date = new Date()
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() - n)
  const pad = (v: number): string => String(v).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const MAP: ResearchMapFile = {
  version: 1,
  anchors: [
    { id: 'a1', label: '触觉/力觉表征学习' },
    { id: 'a3', label: '动作生成与 VLA 时序对齐' },
  ],
  questions: [
    { id: 'q-fresh', anchor: 'a1', text: '触觉表征如何跨传感器迁移', createdAt: daysAgo(3) },
    { id: 'q-cold', anchor: 'a3', text: '力触高频信号如何对齐到动作生成节奏', createdAt: daysAgo(90) },
  ],
  papers: {
    // read today → its question is active
    'fresh.pdf': { rel: 'fresh.pdf', tags: [{ q: 'q-fresh', stance: 'supports' }], taggedBy: 'manual', taggedAt: 1 },
    // read 60 days ago → its question is cooling
    'cold.pdf': { rel: 'cold.pdf', tags: [{ q: 'q-cold', stance: 'supports' }], taggedBy: 'manual', taggedAt: 1 },
    // tagged but never read
    'empty.pdf': { rel: 'empty.pdf', tags: [{ q: 'q-fresh', stance: 'background' }], taggedBy: 'manual', taggedAt: 1 },
  },
}

const RECORDS = {
  'fresh.pdf': { rel: 'fresh.pdf', days: { [daysAgo(0)]: 30 * 60_000 }, updatedAt: 1 },
  'cold.pdf': { rel: 'cold.pdf', days: { [daysAgo(60)]: 42 * 60_000 }, updatedAt: 1 },
  // reading time with no tags anywhere — must show up as untagged work
  'loose.pdf': { rel: 'loose.pdf', days: { [daysAgo(1)]: 7 * 60_000 }, updatedAt: 1 },
}

/** Answer the two GETs the panel makes on mount. */
function stubFetch(): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/dsh-reader/models')) {
      return new Response(JSON.stringify({ ok: true, value: [{ provider: 'ustc', id: 'deepseek-flash' }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/dsh-reader/research-map')) {
      return new Response(JSON.stringify({ ok: true, value: { map: MAP } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/dsh-reader/readtime')) {
      return new Response(JSON.stringify({ ok: true, value: { records: RECORDS } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ ok: false, error: { code: 'internal', message: 'unexpected' } }), { status: 404 })
  })
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  setLanguage('zh')
  stubFetch()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

/** Mount the panel and let both fetches settle. */
async function mountPanel(): Promise<void> {
  await act(async () => {
    root.render(<ResearchMapPanel store={fakeStore()} onClose={() => {}} />)
  })
  // One more flush for the async setState after the two promises resolve.
  await act(async () => { await Promise.resolve() })
}

describe('research map panel (领域追溯)', () => {
  it('joins readtime with the map: minutes land on the linked question only', async () => {
    await mountPanel()
    const text = container.textContent ?? ''
    // The fresh question aggregates fresh.pdf (30 min) while empty.pdf (tagged,
    // never read) adds a paper but no minutes.
    expect(text).toContain('触觉表征如何跨传感器迁移')
    expect(text).toContain('30')
    // The cooling question carries the 42 min read 60 days ago.
    expect(text).toContain('力触高频信号如何对齐到动作生成节奏')
    expect(text).toContain('42')
    // The untagged loose.pdf (7 min) must never leak into a question's minutes.
    expect(text).not.toContain('49')
  })

  it('derives active vs cooling from the last read day, not from stored state', async () => {
    await mountPanel()
    const text = container.textContent ?? ''
    expect(text).toContain('活跃')
    expect(text).toMatch(/60 天未读|idle 60d/)
  })

  it('surfaces read-but-untagged papers in the tagging worklist', async () => {
    await mountPanel()
    const options = [...container.querySelectorAll('option')].map((el) => el.textContent ?? '')
    expect(options.some((label) => label.includes('loose.pdf'))).toBe(true)
    expect(options.some((label) => label.includes('fresh.pdf'))).toBe(false)
  })

  it('renders the anchor rows of the timeline', async () => {
    await mountPanel()
    const text = container.textContent ?? ''
    expect(text).toContain('触觉/力觉表征学习')
    expect(text).toContain('动作生成与 VLA 时序对齐')
    expect(text).toContain('领域时间轴')
  })

  it('shows the empty hint when nothing is tagged yet', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/dsh-reader/models')) {
        return new Response(JSON.stringify({ ok: true, value: [] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/dsh-reader/research-map')) {
        const empty: ResearchMapFile = { version: 1, anchors: MAP.anchors, questions: [], papers: {} }
        return new Response(JSON.stringify({ ok: true, value: { map: empty } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true, value: { records: RECORDS } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    })
    await mountPanel()
    expect(container.textContent ?? '').toContain('还没有打标任何论文')
  })
})
