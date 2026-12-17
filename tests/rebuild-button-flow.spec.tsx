/**
 * Build-alignment button flow: mounts the REAL RebuildButton in jsdom and pins
 * the contract that makes it worth having.
 *
 * 1. **It states a verdict before it is clicked.** A checkout whose `web/` is
 *    behind must say so on mount; otherwise a stale 3847 UI reads as a bug in
 *    the reader rather than as a build waiting to happen.
 * 2. **The restart warning appears only when `lib/` was rebuilt.** `web/` is
 *    live on refresh, so warning about a restart there would train the user to
 *    ignore the warning that matters.
 * 3. **The host's refusal reasons are explained, not swallowed.** "aligned" and
 *    "locked" are both normal answers; a click that silently does nothing is
 *    indistinguishable from a broken button.
 *
 * `fetch` is stubbed at the route level (the same shape the host writes), so no
 * build is ever run.
 * @module dsh-reader/tests/rebuild-button-flow
 */

// @vitest-environment jsdom
import { act } from 'react-dom/test-utils'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RebuildButton } from '../src/client/components/RebuildButton.tsx'
import { setLanguage } from '../src/client/locales.ts'
import type { RebuildStatus } from '../src/core/rebuild.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A status with both sides behind (the state a never-built checkout reports). */
function status(overrides: Partial<RebuildStatus> = {}): RebuildStatus {
  return {
    state: 'idle',
    step: null,
    stale: { lib: true, web: true },
    mtimes: { src: 200, lib: 100, web: 100 },
    startedAt: null,
    finishedAt: null,
    log: '',
    message: '',
    restartRequired: false,
    rebuilt: [],
    ...overrides,
  }
}

/** Stub the two rebuild routes; `started` decides what POST answers. */
function stubRoutes(options: {
  get: () => RebuildStatus
  post?: () => { started: boolean; reason: string | null; status: RebuildStatus }
}): { getCalls: () => number; postCalls: () => number } {
  let gets = 0
  let posts = 0
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (!url.includes('/dsh-reader/rebuild')) {
      return Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'internal', message: 'unexpected' } }), { status: 404 }))
    }
    if (init?.method === 'POST') {
      posts += 1
      const body = options.post?.() ?? { started: true, reason: null, status: status({ state: 'running', step: 'lib' }) }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, value: body }), { status: 200 }))
    }
    gets += 1
    return Promise.resolve(new Response(JSON.stringify({ ok: true, value: options.get() }), { status: 200 }))
  })
  return { getCalls: () => gets, postCalls: () => posts }
}

let mounted: { root: Root; el: HTMLElement } | null = null

function mount(): { root: Root; el: HTMLElement } {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  act(() => { root.render(<RebuildButton />) })
  mounted = { root, el }
  return mounted
}

/** Let the mount fetch and its re-render settle. */
async function settle(waitMs = 15): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => window.setTimeout(resolve, waitMs))
    await Promise.resolve()
  })
}

/** Wait long enough for one poll tick (the button polls every 700ms). */
const POLL_WAIT_MS = 900

/** The header button (there is exactly one). */
function button(el: HTMLElement): HTMLButtonElement {
  const found = el.querySelector('button')
  if (found === null) throw new Error('rebuild button not rendered')
  return found
}

beforeEach(() => { setLanguage('zh') })

afterEach(() => {
  if (mounted !== null) {
    act(() => { mounted!.root.unmount() })
    mounted.el.remove()
    mounted = null
  }
  vi.unstubAllGlobals()
})

describe('RebuildButton', () => {
  it('states that the builds are behind, before any click', async () => {
    stubRoutes({ get: () => status() })
    const { el } = mount()
    await settle()
    expect(button(el).textContent).toBe('产物落后')
    expect(button(el).getAttribute('data-rebuild-state')).toBe('idle')
    // The hint has to name both ports: they are the two surfaces that drift.
    expect(button(el).getAttribute('title')).toContain('3080')
    expect(button(el).getAttribute('title')).toContain('3847')
  })

  it('says so when both sides are already current', async () => {
    stubRoutes({ get: () => status({ stale: { lib: false, web: false } }) })
    const { el } = mount()
    await settle()
    expect(button(el).textContent).toBe('两侧已对齐')
  })

  it('runs the alignment and warns about the restart when lib/ was rebuilt', async () => {
    let phase = 0
    stubRoutes({
      get: () => {
        // 1st read: stale. After the run settles: aligned, restart owed.
        if (phase === 0) return status()
        return status({ state: 'done', stale: { lib: false, web: false }, finishedAt: Date.now(), restartRequired: true, rebuilt: ['lib'] })
      },
      post: () => {
        phase = 1
        return { started: true, reason: null, status: status({ state: 'running', step: 'lib' }) }
      },
    })
    const { el } = mount()
    await settle()
    await act(async () => { button(el).dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    await settle()
    // The in-flight label names the step…
    expect(el.textContent).toContain('对齐中')
    await settle(POLL_WAIT_MS)
    // …then a poll tick settles it into the restart warning.
    expect(el.textContent).toContain('lib/ 已重建')
    expect(el.textContent).toContain('重启 dsh web')
  })

  it('tells the user to refresh when web/ was rebuilt (no restart implied)', async () => {
    // A web rebuild rewrites every asset with a new content hash, so the page
    // that asked for it keeps running the OLD build: "done" alone would be
    // misleading, and the restart warning would be wrong.
    let phase = 0
    stubRoutes({
      get: () => {
        if (phase === 0) return status({ stale: { lib: false, web: true } })
        return status({ state: 'done', stale: { lib: false, web: false }, finishedAt: Date.now(), rebuilt: ['web'] })
      },
      post: () => {
        phase = 1
        return { started: true, reason: null, status: status({ state: 'running', step: 'web', stale: { lib: false, web: true } }) }
      },
    })
    const { el } = mount()
    await settle()
    await act(async () => { button(el).dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    await settle(POLL_WAIT_MS)
    expect(el.textContent).toContain('刷新本页')
    expect(el.textContent).not.toContain('重启 dsh web')
  })

  it('asks for both actions when both sides were rebuilt', async () => {
    let phase = 0
    stubRoutes({
      get: () => {
        if (phase === 0) return status()
        return status({
          state: 'done',
          stale: { lib: false, web: false },
          finishedAt: Date.now(),
          restartRequired: true,
          rebuilt: ['lib', 'web'],
        })
      },
      post: () => {
        phase = 1
        return { started: true, reason: null, status: status({ state: 'running', step: 'lib' }) }
      },
    })
    const { el } = mount()
    await settle()
    await act(async () => { button(el).dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    await settle(POLL_WAIT_MS)
    expect(el.textContent).toContain('刷新本页')
    expect(el.textContent).toContain('重启 dsh web')
  })

  it('explains each refusal instead of doing nothing', async () => {
    stubRoutes({
      get: () => status({ stale: { lib: false, web: false } }),
      post: () => ({ started: false, reason: 'aligned', status: status({ stale: { lib: false, web: false } }) }),
    })
    const { el } = mount()
    await settle()
    await act(async () => { button(el).dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    await settle()
    expect(el.textContent).toContain('无需重建')
  })

  it('shows the build log when one is present', async () => {
    stubRoutes({
      get: () => status({ state: 'failed', message: 'pnpm run build exited with 1', finishedAt: 1, log: 'tsc: error TS1234\n' }),
    })
    const { el } = mount()
    await settle()
    expect(el.textContent).toContain('对齐失败')
    const toggle = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '查看构建输出')
    expect(toggle).toBeDefined()
    await act(async () => { toggle!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    expect(el.querySelector('pre')?.textContent).toContain('TS1234')
  })
})
