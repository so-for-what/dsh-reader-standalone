/**
 * The library tree's empty states: a session without a workspace must say so
 * instead of showing “loading” forever (nothing ever loads with an empty root).
 * @module dsh-reader/tests/library-tree
 */

// @vitest-environment jsdom
import { act } from 'react-dom/test-utils'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { LibraryTree } from '../src/client/components/LibraryTree.tsx'
import type { LibraryStore } from '../src/client/store.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let mounted: { root: Root; el: HTMLElement } | null = null

afterEach(() => {
  if (mounted !== null) {
    act(() => { mounted!.root.unmount() })
    mounted.el.remove()
    mounted = null
  }
})

/** A store stub exposing only what a render pass reads. */
function renderWith(state: Record<string, unknown>): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  const store = {
    getSnapshot: () => state as never,
    subscribe: () => () => {},
  } as unknown as LibraryStore
  act(() => { root.render(<LibraryTree store={store} />) })
  mounted = { root, el }
  return el
}

describe('LibraryTree empty states', () => {
  it('tells the user there is no workspace instead of loading forever', () => {
    const el = renderWith({ root: '', missing: false, dirs: {}, expanded: [], loading: [] })
    expect(el.textContent).toContain('当前会话没有工作目录')
    expect(el.textContent).not.toContain('加载')
  })

  it('still reports a missing library folder when the workspace exists', () => {
    const el = renderWith({ root: '/ws', missing: true, dirs: {}, expanded: [], loading: [] })
    expect(el.textContent).toContain('library 目录不存在')
  })
})
