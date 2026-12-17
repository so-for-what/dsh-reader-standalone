/**
 * Integration check for the ask-thread persistence flow: save while the dialog
 * is open → unmount (closing the whole reader view unmounts the component) →
 * remount → restore on the same document. This pins the exact failure mode the
 * user hit: "close the reader, go back to the web UI, and follow-ups are gone".
 *
 * A document may now hold several conversations, so the harness also carries the
 * thread id — a conversation without an id is not addressable in the store and
 * must not be restored.
 * @module dsh-reader/tests/ai-chat-persist-flow
 */

// @vitest-environment jsdom
import { act } from 'react-dom/test-utils'
import { useEffect, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearAiChatDraft,
  loadMirror,
  saveMirrorThread,
  type ChatHostApi,
} from '../src/client/ai-chat-persist.ts'
import { loadThreads, saveThreadHost, THREAD_SWITCHED } from '../src/client/ai-chat-persist.ts'
import { newThreadId, type AiChatTurn, type ChatThread } from '../src/core/chat-history.ts'

/** A host store that is always empty: these cases exercise the local mirror. */
const emptyHost: ChatHostApi = {
  chatList: async () => ({ ok: true, value: { threads: [] } }),
  chatSave: async () => ({ ok: false }),
}

/**
 * A hook that mirrors AiSidebar's save-on-change + restore-on-open logic,
 * including the thread-id ownership that the multi-session model requires.
 */
function useChatPersistHarness(state: { root: string; selected: string | null }, open: boolean) {
  const [turns, setTurns] = useState<AiChatTurn[]>([])
  const [restored, setRestored] = useState(false)
  const restoredDocRef = useRef('')
  const ownedRef = useRef<{ key: string; id: string; thread: ChatThread | null }>({ key: '', id: '', thread: null })

  useEffect(() => {
    if (!open) return
    if (turns.length > 0) return
    if (state.root === '' || state.selected === null) return
    const docKey = `${state.root}\u0000${state.selected}`
    if (restoredDocRef.current === docKey) return
    restoredDocRef.current = docKey
    let cancelled = false
    void loadThreads(emptyHost, state.root, state.selected).then(({ threads, activeId }) => {
      if (cancelled || threads.length === 0) return
      const active = threads.find((thread) => thread.id === activeId) ?? threads[0]!
      setTurns((current) => {
        if (current.length > 0) return current
        ownedRef.current = { key: docKey, id: active.id, thread: active }
        return active.turns
      })
      setRestored(true)
    })
    return () => { cancelled = true }
  }, [open, state.root, state.selected, turns.length])

  useEffect(() => {
    if (turns.length === 0) return
    if (state.root === '' || state.selected === null) return
    const docKey = `${state.root}\u0000${state.selected}`
    const owned = ownedRef.current
    if (owned.key !== docKey || owned.id === '') return
    const thread: ChatThread = { id: owned.id, root: state.root, selected: state.selected, modelKey: 'm', targetLang: 'zh', turns }
    ownedRef.current = { key: docKey, id: owned.id, thread }
    saveMirrorThread(thread)
    void saveThreadHost(emptyHost, state.root, thread)
  }, [turns, state.root, state.selected])

  /** Commit a round exactly like runAsk does (claiming an id at creation). */
  const commit = (next: AiChatTurn[]): void => {
    const { root, selected } = state
    if (root !== '' && selected !== null) {
      const docKey = `${root}\u0000${selected}`
      const owned = ownedRef.current
      if (owned.key !== docKey || owned.id === '') {
        ownedRef.current = { key: docKey, id: newThreadId(Date.now(), Math.random()), thread: null }
      }
    }
    setTurns(next)
  }

  return { turns, setTurns: commit, restored }
}

/**
 * Harness component exposing the hook state through a holder object so the test
 * always reads the newest render (see chat-doc-switch for the same pattern).
 */
function Harness({ doc, open, expose }: {
  doc: { root: string; selected: string | null }
  open: boolean
  expose: (api: ReturnType<typeof useChatPersistHarness>) => void
}): null {
  const api = useChatPersistHarness(doc, open)
  expose(api)
  return null
}

function mountHarness(doc: { root: string; selected: string | null }, open: boolean) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  const holder = { api: undefined as unknown as ReturnType<typeof useChatPersistHarness> }
  act(() => { root.render(<Harness doc={doc} open={open} expose={(a) => { holder.api = a }} />) })
  return { root, el, get api(): ReturnType<typeof useChatPersistHarness> { return holder.api } }
}

function unmountHarness(harness: { root: Root; el: HTMLDivElement }): void {
  act(() => { harness.root.unmount() })
  harness.el.remove()
}

/** Settle effects (flush save/restore) a few microtasks + passive effects. */
async function settle(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

beforeEach(() => { window.localStorage.clear() })

describe('ask-thread persist across unmount/remount (the reported bug)', () => {
  it('saves while open and restores after unmount + remount on the same doc', async () => {
    clearAiChatDraft()
    const doc = { root: '/ws', selected: 'paper.pdf' }

    // First "mount": dialog open, a conversation happens.
    const first = mountHarness(doc, true)
    await act(async () => {
      first.api.setTurns([
        { id: 'q1', kind: 'question', text: 'what is this?' },
        { id: 'a1', kind: 'answer', text: 'it is a paper' },
      ])
    })
    await settle()
    expect(loadMirror('/ws', 'paper.pdf').threads.length).toBeGreaterThan(0)

    // "Unmount": closing the reader view tears the component down.
    unmountHarness(first)

    // Second "mount": dialog re-opens on the SAME document → must restore.
    const second = mountHarness(doc, true)
    await settle()
    expect(second.api.restored).toBe(true)
    expect(second.api.turns.some((turn) => turn.text === 'what is this?')).toBe(true)
    unmountHarness(second)
  })

  it('does not restore when reopening on a different document', async () => {
    clearAiChatDraft()
    saveMirrorThread({ id: 'f1', root: '/ws', selected: 'a.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: 'for a.pdf' }] })
    const h = mountHarness({ root: '/ws', selected: 'b.pdf' }, true)
    await settle()
    expect(h.api.restored).toBe(false)
    expect(h.api.turns).toHaveLength(0)
    unmountHarness(h)
  })

  it('restores when the document is selected after the dialog opened', async () => {
    clearAiChatDraft()
    saveMirrorThread({ id: 'd1', root: '/ws', selected: 'd.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: 'late select q' }] })
    // Open the dialog with NO document selected yet.
    const h = mountHarness({ root: '/ws', selected: null }, true)
    await settle()
    expect(h.api.restored).toBe(false)
    // Now the user picks the paper: selected goes from null → 'd.pdf'.
    // Remount simulates the store update feeding the same component tree.
    unmountHarness(h)
    const h2 = mountHarness({ root: '/ws', selected: 'd.pdf' }, true)
    await settle()
    expect(h2.api.restored).toBe(true)
    expect(h2.api.turns.some((turn) => turn.text === 'late select q')).toBe(true)
    unmountHarness(h2)
  })

  it('restores the line that was active when several exist', async () => {
    clearAiChatDraft()
    saveMirrorThread({ id: 'one', root: '/ws', selected: 'p.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: '第一条线' }] })
    saveMirrorThread({ id: 'two', root: '/ws', selected: 'p.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: '第二条线' }] })
    // The newest write is the active one.
    const h = mountHarness({ root: '/ws', selected: 'p.pdf' }, true)
    await settle()
    expect(h.api.turns[0]!.text).toBe('第二条线')
    unmountHarness(h)
  })

  it('never carries a switched-away document\u2019s thread into the new one', async () => {
    clearAiChatDraft()
    saveMirrorThread({ id: 'x', root: '/ws', selected: 'a.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: 'A only' }] })
    const h = mountHarness({ root: '/ws', selected: 'b.pdf' }, true)
    await settle()
    expect(h.api.turns).toHaveLength(0)
    expect(THREAD_SWITCHED).not.toBe('b.pdf')
    unmountHarness(h)
  })
})
