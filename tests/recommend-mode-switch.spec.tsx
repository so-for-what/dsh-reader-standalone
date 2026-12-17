/**
 * The two entry points are PEERS, not “search plus an extra box”.
 *
 * Reported symptom: the panel showed `未命名搜索 · 0 篇 / 重命名 / 删除此会话 /
 * 新建搜索` and then, immediately underneath, `按线索查` with its own input. Read
 * top to bottom that says “this clue lookup belongs to that search session” —
 * which is false: the session store belongs to semantic search, the lookup has
 * its own (now persisted) result, and only one of them spends model quota. A tab
 * switch is what makes the relationship legible, so this suite pins it:
 * exactly one entry point is on screen at a time, and the session bar only exists
 * where the sessions do.
 * @module dsh-reader/tests/recommend-mode-switch
 */
// @vitest-environment jsdom

import { act } from 'react-dom/test-utils'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RecommendPanel } from '../src/client/components/RecommendPanel.tsx'
import type { LibraryStore } from '../src/client/store.ts'

const ROOT = '/tmp/ws'

/** Minimal store: the panel only reads `root` for the mode/lookup wiring. */
function fakeStore(): LibraryStore {
  const state = { root: ROOT, selected: '', entries: [], progresses: {}, glossary: {}, backlog: [], aiChatOpen: false }
  return { state, subscribe: () => () => {}, getSnapshot: () => state, openPdf: vi.fn() } as unknown as LibraryStore
}

let mounted: Array<{ root: Root; el: HTMLElement }> = []

function mount(): { root: Root; el: HTMLElement } {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  act(() => { root.render(<RecommendPanel store={fakeStore()} onClose={() => {}} />) })
  const entry = { root, el }
  mounted.push(entry)
  return entry
}

async function settle(waitMs = 20): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => window.setTimeout(resolve, waitMs))
    await Promise.resolve()
  })
}

const buttons = (el: HTMLElement): HTMLButtonElement[] => [...el.querySelectorAll('button')] as HTMLButtonElement[]
const buttonByText = (el: HTMLElement, text: string): HTMLButtonElement | undefined =>
  buttons(el).find((button) => button.textContent?.includes(text))
const lookupInput = (el: HTMLElement): HTMLTextAreaElement | null =>
  el.querySelector('[data-lookup-input]')

/** Just enough of a model list for the panel's model select to render. */
const MODELS = [
  { provider: 'ustc', id: 'deepseek-flash' },
]

beforeEach(() => {
  window.localStorage.clear()
  // The panel loads its model list on mount and lists host jobs; both must
  // answer in the host's envelope shape or the component throws before any
  // assertion runs.
  const json = (value: unknown): Response =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input)
    if (url.includes('/dsh-reader/models')) return json(MODELS)
    if (url.includes('/dsh-reader/recommend/jobs')) return json({ jobs: [] })
    return json({})
  }))
})

afterEach(() => {
  for (const entry of mounted) {
    act(() => { entry.root.unmount() })
    entry.el.remove()
  }
  mounted = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the two entry points are peers', () => {
  it('opens on semantic search, with the sessions and their query box', async () => {
    const { el } = mount()
    await settle()
    // Semantic search owns the session store, so its controls are present.
    expect(buttonByText(el, '新建搜索')).toBeDefined()
    expect(el.querySelector('[data-recommend-query]')).not.toBeNull()
    // …and the clue lookup is NOT on screen at the same time.
    expect(lookupInput(el)).toBeNull()
  })

  it('switching to the clue lookup hides the session bar entirely', async () => {
    const { el } = mount()
    await settle()
    act(() => { buttonByText(el, '按线索查')!.click() })
    await settle()
    // The lookup's own input appears…
    expect(lookupInput(el)).not.toBeNull()
    // …and everything that answers “which parked search is this” disappears.
    // Leaving the session bar visible is exactly what made the lookup read as a
    // sub-box of the search session.
    expect(buttonByText(el, '新建搜索')).toBeUndefined()
    expect(buttonByText(el, '重命名')).toBeUndefined()
    expect(el.querySelector('[data-recommend-query]')).toBeNull()
  })

  it('switching back restores the search view', async () => {
    const { el } = mount()
    await settle()
    act(() => { buttonByText(el, '按线索查')!.click() })
    await settle()
    act(() => { buttonByText(el, '语义检索')!.click() })
    await settle()
    expect(el.querySelector('[data-recommend-query]')).not.toBeNull()
    expect(lookupInput(el)).toBeNull()
  })

  it('shows what each mode costs, because only one of them spends quota', async () => {
    const { el } = mount()
    await settle()
    expect(el.textContent).toContain('消耗模型额度')
    act(() => { buttonByText(el, '按线索查')!.click() })
    await settle()
    expect(el.textContent).toContain('不消耗额度')
  })
})
