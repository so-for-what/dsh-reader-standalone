/**
 * Document-switch and multi-session regression: a conversation must stay
 * attached to the paper it was asked about, and a paper must be able to hold
 * several independent conversations at once.
 *
 * The reported pain was "读另一篇就把这篇的对话顶掉了". The failure modes pinned
 * here:
 *
 * 1. **Cross-filing.** Opening paper A, asking, then selecting paper B while the
 *    dialog stays mounted: the turns still in state belong to A, so the save
 *    path must file them under A — never under B.
 * 2. **Loss on switch.** Switching away must not drop A's thread; coming back to
 *    A restores it and it can be continued.
 * 3. **Sibling isolation.** Two lines on the SAME paper keep their own turns:
 *    extending one neither overwrites nor is overwritten by the other.
 *
 * The harness mirrors AiSidebar's persistence effects (restore / switch / save,
 * plus the session actions) — a faithful copy of that control flow, so a
 * regression in the ownership rules shows up here.
 * @module dsh-reader/tests/chat-doc-switch
 */

// @vitest-environment jsdom
import { act } from 'react-dom/test-utils'
import { useEffect, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  loadThreads,
  saveAiChatDraft,
  saveThreadHost,
  THREAD_SWITCHED,
  type ChatHostApi,
} from '../src/client/ai-chat-persist.ts'
import { newThreadId, type ChatThread, type AiChatTurn } from '../src/core/chat-history.ts'

/** An in-memory stand-in for the host chat store (threads keyed by id). */
function createFakeHost(seed: ChatThread[] = []) {
  const store = new Map<string, ChatThread>(seed.map((thread) => [thread.id, thread]))
  const api: ChatHostApi = {
    chatList: async (_cwd, selected) => ({
      ok: true,
      value: {
        threads: [...store.values()]
          .filter((thread) => selected === undefined || thread.selected === selected)
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
      },
    }),
    chatSave: async (cwd, thread) => {
      store.set(thread.id, { ...thread, root: cwd, updatedAt: Date.now() })
      return { ok: true, value: { thread: store.get(thread.id)! } }
    },
    chatRename: async (_cwd, id, title) => {
      const existing = store.get(id)
      if (existing === undefined) return { ok: false }
      store.set(id, { ...existing, title })
      return { ok: true, value: { thread: store.get(id)! } }
    },
    chatRemove: async (_cwd, target) => {
      let removed = 0
      for (const [id, thread] of [...store.entries()]) {
        if (target.id !== undefined && id !== target.id) continue
        if (target.selected !== undefined && thread.selected !== target.selected) continue
        store.delete(id)
        removed += 1
      }
      return { ok: true, value: { removed } }
    },
  }
  return { store, api }
}

const ROOT = '/ws'

// The localStorage mirror is the load fallback, so a line left behind by an
// earlier test would be restored into the next one's empty host store and make
// the "fresh line" assertions see ghosts.
beforeEach(() => { window.localStorage.clear() })

/**
 * Mirrors AiSidebar's persistence control flow: `ownedThreadRef` remembers which
 * document AND line the live turns belong to, the switch effect files leftovers
 * back under their own document, the save effect refuses to write across
 * documents, and the session actions create / pick / delete lines.
 */
function useChatHarness(
  state: { root: string; selected: string | null },
  api: ChatHostApi,
  open = true,
) {
  const [turns, setTurns] = useState<AiChatTurn[]>([])
  const [restored, setRestored] = useState(false)
  const [docThreads, setDocThreads] = useState<ChatThread[]>([])
  const [activeId, setActiveId] = useState('')
  const historyTimerRef = useRef<number | null>(null)
  const restoredDocRef = useRef('')
  const ownedThreadRef = useRef<{ key: string; id: string; thread: ChatThread | null }>({ key: '', id: '', thread: null })
  const [modelKey] = useState('m')

  const docKey = state.root !== '' && state.selected !== null ? `${state.root}\u0000${state.selected}` : ''

  // restore
  useEffect(() => {
    if (!open) return
    if (turns.length > 0) return
    const { root, selected } = state
    if (root === '' || selected === null) return
    const key = `${root}\u0000${selected}`
    if (restoredDocRef.current === key) return
    restoredDocRef.current = key
    let cancelled = false
    void loadThreads(api, root, selected).then(({ threads, activeId: wanted }) => {
      if (cancelled) return
      setDocThreads(threads)
      if (threads.length === 0) return
      const active = threads.find((thread) => thread.id === wanted) ?? threads[0]!
      setTurns((current) => {
        if (current.length > 0) return current
        ownedThreadRef.current = { key, id: active.id, thread: { ...active, root, selected } }
        setActiveId(active.id)
        return active.turns
      })
      setRestored(true)
    })
    return () => { cancelled = true }
  }, [open, state.root, state.selected, turns.length, api])

  // document switch: file the old line under ITS document, then start clean
  useEffect(() => {
    const { root, selected } = state
    if (root === '' || selected === null) return
    const key = `${root}\u0000${selected}`
    const owned = ownedThreadRef.current
    if (owned.key === '' || owned.key === key) return
    if (historyTimerRef.current !== null) {
      window.clearTimeout(historyTimerRef.current)
      historyTimerRef.current = null
    }
    if (owned.thread !== null && owned.thread.turns.length > 0) {
      saveAiChatDraft(owned.thread)
      void saveThreadHost(api, owned.thread.root, owned.thread)
    }
    ownedThreadRef.current = { key: THREAD_SWITCHED, id: '', thread: null }
    restoredDocRef.current = ''
    setTurns([])
    setDocThreads([])
    setActiveId('')
  }, [state.root, state.selected, api])

  // save, always under the owning document AND line
  useEffect(() => {
    if (turns.length === 0) return
    const { root, selected } = state
    if (root === '' || selected === null) return
    const key = `${root}\u0000${selected}`
    const owned = ownedThreadRef.current
    if (owned.key !== key || owned.id === '') return
    const thread: ChatThread = { id: owned.id, root, selected, modelKey, targetLang: 'zh', turns }
    ownedThreadRef.current = { key, id: owned.id, thread }
    saveAiChatDraft(thread)
    setDocThreads((previous) => [thread, ...previous.filter((entry) => entry.id !== thread.id)])
    if (historyTimerRef.current !== null) window.clearTimeout(historyTimerRef.current)
    historyTimerRef.current = window.setTimeout(() => {
      historyTimerRef.current = null
      void saveThreadHost(api, root, thread)
    }, 50)
  }, [turns, state.root, state.selected, modelKey, api])

  /** Commit a round exactly like runAsk: claiming ownership at creation time. */
  const commit = (next: AiChatTurn[]): void => {
    const { root, selected } = state
    if (root !== '' && selected !== null) {
      const key = `${root}\u0000${selected}`
      const owned = ownedThreadRef.current
      if (owned.key !== key || owned.id === '') {
        const id = owned.key === key && owned.id !== '' ? owned.id : newThreadId(Date.now(), Math.random())
        ownedThreadRef.current = { key, id, thread: null }
        setActiveId(id)
      }
    }
    setTurns(next)
  }

  /** Start a fresh line on the current document (AiSidebar.startNewThread). */
  const startNew = (): void => {
    ownedThreadRef.current = { key: docKey, id: newThreadId(Date.now(), Math.random()), thread: null }
    setActiveId(ownedThreadRef.current.id)
    setTurns([])
  }

  /** Show another stored line (AiSidebar.switchThread). */
  const pick = (id: string): void => {
    const target = docThreads.find((thread) => thread.id === id)
    if (target === undefined) return
    const { root, selected } = state
    if (root === '' || selected === null) return
    ownedThreadRef.current = { key: `${root}\u0000${selected}`, id, thread: { ...target, root, selected } }
    setActiveId(id)
    setTurns(target.turns)
  }

  /** Delete the line on screen (AiSidebar.deleteActiveThread). */
  const removeActive = (): void => {
    const owned = ownedThreadRef.current
    if (owned.thread !== null) void api.chatRemove?.(state.root, { id: owned.id })
    const remaining = docThreads.filter((thread) => thread.id !== owned.id)
    setDocThreads(remaining)
    ownedThreadRef.current = { key: docKey, id: newThreadId(Date.now(), Math.random()), thread: null }
    setActiveId(ownedThreadRef.current.id)
    setTurns([])
  }

  return { turns, setTurns: commit, restored, docThreads, activeId, startNew, pick, removeActive }
}

function Harness({ doc, api, expose }: {
  doc: { root: string; selected: string | null }
  api: ChatHostApi
  expose: (api: ReturnType<typeof useChatHarness>) => void
}): null {
  const handle = useChatHarness(doc, api)
  expose(handle)
  return null
}

function mount(doc: { root: string; selected: string | null }, api: ChatHostApi) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  // The holder object is created FIRST and mutated by `expose`, so the caller's
  // `result.handle` always points at the newest render's state. Returning a
  // snapshot of a local variable would freeze the caller on the first render —
  // which silently made the multi-session assertions read empty state.
  const holder = { handle: undefined as unknown as ReturnType<typeof useChatHarness> }
  const expose = (h: ReturnType<typeof useChatHarness>): void => { holder.handle = h }
  /** Re-render with a (possibly changed) document, keeping the same holder. */
  const render = (next: { root: string; selected: string | null }): void => {
    act(() => { root.render(<Harness doc={next} api={api} expose={expose} />) })
  }
  render(doc)
  return {
    root,
    el,
    render,
    get handle(): ReturnType<typeof useChatHarness> { return holder.handle },
  }
}

/** Settle effects and let the debounce timer fire. */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => window.setTimeout(resolve, 80))
    await Promise.resolve()
  })
}

describe('ask thread stays attached to its own document', () => {
  it('files A\u2019s conversation under A when the user switches to B', async () => {
    const host = createFakeHost()
    const current = { root: ROOT, selected: 'a.pdf' as string | null }
    const h = mount(current, host.api)
    await settle()

    await act(async () => {
      h.handle.setTurns([
        { id: 'q', kind: 'question', text: 'A 的问题' },
        { id: 'a', kind: 'answer', text: 'A 的回答' },
      ])
    })
    await settle()

    // The user now selects paper B — the dialog stays mounted.
    current.selected = 'b.pdf'
    h.render(current)
    await settle()

    // A keeps its own thread; B is untouched (not cross-filed).
    const aThreads = [...host.store.values()].filter((t) => t.selected === 'a.pdf')
    expect(aThreads).toHaveLength(1)
    expect(aThreads[0]!.turns.map((t) => t.text)).toEqual(['A 的问题', 'A 的回答'])
    expect([...host.store.values()].some((t) => t.selected === 'b.pdf')).toBe(false)
    expect(h.handle.turns).toHaveLength(0)
    act(() => { h.root.unmount() })
    h.el.remove()
  })

  it('restores A\u2019s thread when the user comes back to A', async () => {
    const host = createFakeHost()
    const current = { root: ROOT, selected: 'a.pdf' as string | null }
    const h = mount(current, host.api)
    await settle()

    await act(async () => { h.handle.setTurns([{ id: 'q', kind: 'question', text: 'A 的问题' }]) })
    await settle()

    current.selected = 'b.pdf'
    h.render(current)
    await settle()
    current.selected = 'a.pdf'
    h.render(current)
    await settle()

    expect(h.handle.turns.map((t) => t.text)).toEqual(['A 的问题'])
    act(() => { h.root.unmount() })
    h.el.remove()
  })

  it('keeps two papers\u2019 conversations independent across many switches', async () => {
    const host = createFakeHost()
    const current = { root: ROOT, selected: 'a.pdf' as string | null }
    const h = mount(current, host.api)
    await settle()

    await act(async () => { h.handle.setTurns([{ id: 'qa', kind: 'question', text: 'A 独有' }]) })
    await settle()

    current.selected = 'b.pdf'
    h.render(current)
    await settle()
    await act(async () => { h.handle.setTurns([{ id: 'qb', kind: 'question', text: 'B 独有' }]) })
    await settle()

    const byText = (doc: string) => [...host.store.values()].filter((t) => t.selected === doc).map((t) => t.turns[0]!.text)
    expect(byText('a.pdf')).toEqual(['A 独有'])
    expect(byText('b.pdf')).toEqual(['B 独有'])

    current.selected = 'a.pdf'
    h.render(current)
    await settle()
    expect(h.handle.turns.map((t) => t.text)).toEqual(['A 独有'])

    act(() => { h.root.unmount() })
    h.el.remove()
  })
})

describe('one paper may hold several conversations', () => {
  it('keeps two lines of the same paper independent', async () => {
    const host = createFakeHost()
    const current = { root: ROOT, selected: 'a.pdf' as string | null }
    const h = mount(current, host.api)
    await settle()

    // Line 1: a survey question.
    await act(async () => { h.handle.setTurns([{ id: 'q1', kind: 'question', text: '整体讲了什么' }]) })
    await settle()
    const firstId = h.handle.activeId
    expect(firstId).not.toBe('')

    // "New session" → a second, independent line on the SAME paper.
    act(() => { h.handle.startNew() })
    await settle()
    expect(h.handle.turns).toHaveLength(0)
    expect(h.handle.activeId).not.toBe(firstId)

    await act(async () => { h.handle.setTurns([{ id: 'q2', kind: 'question', text: '只看公式 3' }]) })
    await settle()
    const secondId = h.handle.activeId

    // Both lines live in the store, each with its own question.
    const stored = [...host.store.values()].filter((t) => t.selected === 'a.pdf')
    expect(stored).toHaveLength(2)
    expect(stored.find((t) => t.id === firstId)!.turns[0]!.text).toBe('整体讲了什么')
    expect(stored.find((t) => t.id === secondId)!.turns[0]!.text).toBe('只看公式 3')

    // Switching back shows the first line again, untouched.
    act(() => { h.handle.pick(firstId) })
    await settle()
    expect(h.handle.turns.map((t) => t.text)).toEqual(['整体讲了什么'])

    act(() => { h.root.unmount() })
    h.el.remove()
  })

  it('lists every line of the open paper and none of another paper', async () => {
    const host = createFakeHost([
      { id: 'a1', root: ROOT, selected: 'a.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: 'A 线一' }] },
      { id: 'a2', root: ROOT, selected: 'a.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: 'A 线二' }] },
      { id: 'b1', root: ROOT, selected: 'b.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: 'B 线' }] },
    ])
    const h = mount({ root: ROOT, selected: 'a.pdf' }, host.api)
    await settle()
    expect(h.handle.docThreads.map((t) => t.id).sort()).toEqual(['a1', 'a2'])
    act(() => { h.root.unmount() })
    h.el.remove()
  })

  it('deletes only the line on screen', async () => {
    const host = createFakeHost([
      { id: 'keep', root: ROOT, selected: 'a.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: '保留' }] },
      { id: 'drop', root: ROOT, selected: 'a.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: '删除' }] },
    ])
    const h = mount({ root: ROOT, selected: 'a.pdf' }, host.api)
    await settle()
    act(() => { h.handle.pick('drop') })
    await settle()
    act(() => { h.handle.removeActive() })
    await settle()

    const remaining = [...host.store.values()].filter((t) => t.selected === 'a.pdf')
    expect(remaining.map((t) => t.id)).toEqual(['keep'])
    act(() => { h.root.unmount() })
    h.el.remove()
  })

  it('does not carry a line from one paper into another when starting a new one', async () => {
    const host = createFakeHost([
      { id: 'a1', root: ROOT, selected: 'a.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: 'A 的线' }] },
    ])
    const current = { root: ROOT, selected: 'a.pdf' as string | null }
    const h = mount(current, host.api)
    await settle()
    expect(h.handle.turns).toHaveLength(1)

    // Switch papers, then start a fresh line on B.
    current.selected = 'b.pdf'
    h.render(current)
    await settle()
    act(() => { h.handle.startNew() })
    await settle()
    await act(async () => { h.handle.setTurns([{ id: 'qb', kind: 'question', text: 'B 的新线' }]) })
    await settle()

    const forA = [...host.store.values()].filter((t) => t.selected === 'a.pdf')
    const forB = [...host.store.values()].filter((t) => t.selected === 'b.pdf')
    expect(forA.map((t) => t.turns[0]!.text)).toEqual(['A 的线'])
    expect(forB.map((t) => t.turns[0]!.text)).toEqual(['B 的新线'])
    act(() => { h.root.unmount() })
    h.el.remove()
  })
})
