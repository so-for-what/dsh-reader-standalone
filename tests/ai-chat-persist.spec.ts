// @vitest-environment jsdom
/**
 * Tests for the client half of ask-thread persistence: the two layers (host
 * store + localStorage mirror), the per-document index that lets one paper hold
 * SEVERAL conversations, the upgrade path from the older single-thread keys, and
 * the host-first / mirror-fallback load contract.
 *
 * jsdom is used so the legacy-key upgrade cases can seed real localStorage; the
 * module itself also has an in-memory fallback.
 * @module dsh-reader/tests/ai-chat-persist
 */

import { beforeEach, describe, expect, it } from 'vitest'
import {
  AI_CHAT_DRAFT_KEY,
  clearAiChatDraft,
  clearMirrorDocument,
  indexKey,
  loadAiChatDraft,
  loadMirror,
  loadThreads,
  mirrorKey,
  parseAiChatDraft,
  removeDocumentThreads,
  removeThreadEverywhere,
  renameThread,
  saveAiChatDraft,
  saveMirrorActive,
  saveMirrorThread,
  saveThread,
  saveThreadHost,
  threadMirrorKey,
  trimDraft,
  type ChatHostApi,
} from '../src/client/ai-chat-persist.ts'
import { CHAT_TURN_CAP, type ChatThread } from '../src/core/chat-history.ts'

const ROOT = '/ws/lib'

function thread(overrides: Partial<ChatThread> = {}): ChatThread {
  return {
    id: 't-1',
    root: ROOT,
    selected: 'paper.pdf',
    modelKey: 'ustc\u0000deepseek-v4-flash-ascend',
    targetLang: 'zh',
    reasoningEffort: 'high',
    turns: [
      { id: 'a', kind: 'scope', text: 'source quote' },
      { id: 'b', kind: 'question', text: 'what is this?' },
      { id: 'c', kind: 'answer', text: 'an explanation' },
    ],
    ...overrides,
  }
}

/** A fake ReaderApi: one in-memory host store, recording calls. */
function fakeApi(host: ChatThread[] = [], ok = true) {
  const calls = { saves: [] as ChatThread[], renames: [] as Array<{ id: string; title: string }>, removes: [] as Array<{ id?: string; selected?: string }> }
  const api: ChatHostApi = {
    chatList: async () => ({ ok, value: { threads: host } }),
    chatSave: async (_cwd, value) => { calls.saves.push(value); return { ok, value: { thread: value } } },
    chatRename: async (_cwd, id, title) => { calls.renames.push({ id, title }); return { ok, value: { thread: null } } },
    chatRemove: async (_cwd, target) => { calls.removes.push(target); return { ok, value: { removed: 1 } } },
  }
  return { api, calls }
}

beforeEach(() => {
  clearMirrorDocument(ROOT, 'paper.pdf')
  clearMirrorDocument(ROOT, 'other.pdf')
  clearMirrorDocument(ROOT, 'solo.pdf')
  clearMirrorDocument(ROOT, 'keep.pdf')
  clearMirrorDocument(ROOT, 'drop.pdf')
  clearMirrorDocument(ROOT, 'never-seen.pdf')
  clearAiChatDraft()
})

describe('parseAiChatDraft / trimDraft', () => {
  it('round-trips a valid thread', () => {
    const parsed = parseAiChatDraft(JSON.stringify(thread()))
    expect(parsed).not.toBeNull()
    expect(parsed!.id).toBe('t-1')
    expect(parsed!.reasoningEffort).toBe('high')
    expect(parsed!.turns).toHaveLength(3)
  })

  it('returns null for empty / malformed input', () => {
    expect(parseAiChatDraft(null)).toBeNull()
    expect(parseAiChatDraft('')).toBeNull()
    expect(parseAiChatDraft('not json')).toBeNull()
    expect(parseAiChatDraft(JSON.stringify({ selected: 'a.pdf', turns: [] }))).toBeNull() // no id
  })

  it('trims to the turn cap when a thread has too many turns', () => {
    const many = Array.from({ length: CHAT_TURN_CAP + 40 }, (_, i) => ({ id: `t${i}`, kind: 'answer' as const, text: `a${i}` }))
    const trimmed = trimDraft(thread({ turns: many }))
    expect(trimmed.turns.length).toBeLessThanOrEqual(CHAT_TURN_CAP)
    expect(trimmed.turns[trimmed.turns.length - 1].text).toBe(`a${CHAT_TURN_CAP + 39}`)
  })

  it('keeps an already-small thread intact', () => {
    expect(trimDraft(thread()).turns).toHaveLength(3)
  })
})

describe('per-document mirror (several lines per document)', () => {
  it('mirrors several threads of one document side by side', () => {
    saveMirrorThread(thread({ id: 'survey', turns: [{ id: 'q', kind: 'question', text: '整体综述' }] }))
    saveMirrorThread(thread({ id: 'formula', turns: [{ id: 'q', kind: 'question', text: '只看公式 3' }] }))

    const mirror = loadMirror(ROOT, 'paper.pdf')
    expect(mirror.threads.map((t) => t.id).sort()).toEqual(['formula', 'survey'])
    expect(mirror.activeId).toBe('formula') // the newest write is active
  })

  it('keeps different documents apart', () => {
    saveMirrorThread(thread({ id: 'a1' }))
    saveMirrorThread(thread({ id: 'b1', selected: 'other.pdf' }))
    expect(loadMirror(ROOT, 'paper.pdf').threads.map((t) => t.id)).toEqual(['a1'])
    expect(loadMirror(ROOT, 'other.pdf').threads.map((t) => t.id)).toEqual(['b1'])
  })

  it('remembers which line was active', () => {
    saveMirrorThread(thread({ id: 'one' }))
    saveMirrorThread(thread({ id: 'two' }))
    saveMirrorActive(ROOT, 'paper.pdf', 'one')
    expect(loadMirror(ROOT, 'paper.pdf').activeId).toBe('one')
    expect(loadAiChatDraft(ROOT, 'paper.pdf')!.id).toBe('one')
  })

  it('drops one line without touching its siblings', () => {
    saveMirrorThread(thread({ id: 'keep' }))
    saveMirrorThread(thread({ id: 'drop' }))
    clearAiChatDraft(ROOT, 'drop.pdf')
    saveMirrorThread(thread({ id: 'doc-keep', selected: 'drop.pdf' }))
    saveMirrorThread(thread({ id: 'doc-drop', selected: 'drop.pdf' }))
    clearMirrorDocument(ROOT, 'drop.pdf')
    expect(loadMirror(ROOT, 'drop.pdf').threads).toHaveLength(0)
    expect(loadMirror(ROOT, 'paper.pdf').threads.map((t) => t.id).sort()).toEqual(['drop', 'keep'])
  })

  it('writes the legacy slot too, so an older bundle still finds a thread', () => {
    saveAiChatDraft(thread())
    expect(loadAiChatDraft(ROOT, 'paper.pdf')!.turns).toHaveLength(3)
    expect(loadAiChatDraft()!.id).toBe('t-1')
  })

  it('upgrades a legacy single-thread mirror into the multi-line shape', () => {
    // What a pre-multi-thread build left behind: one thread under the document.
    const legacy = { id: 'legacy', root: ROOT, selected: 'solo.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: '旧镜像' }] }
    window.localStorage.setItem(mirrorKey(ROOT, 'solo.pdf'), JSON.stringify(legacy))
    const mirror = loadMirror(ROOT, 'solo.pdf')
    expect(mirror.threads).toHaveLength(1)
    expect(mirror.threads[0]!.turns[0]!.text).toBe('旧镜像')
    expect(mirror.activeId).toBe('legacy')
  })

  it('upgrades the very old single-slot key when it matches the document', () => {
    const legacy = { id: 'slot', root: ROOT, selected: 'solo.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: '更旧的槽位' }] }
    window.localStorage.setItem(AI_CHAT_DRAFT_KEY, JSON.stringify(legacy))
    expect(loadMirror(ROOT, 'solo.pdf').threads[0]!.turns[0]!.text).toBe('更旧的槽位')
    // …and is NOT handed to a different document.
    expect(loadMirror(ROOT, 'never-seen.pdf').threads).toHaveLength(0)
  })

  it('uses per-thread and per-document-index keys', () => {
    saveMirrorThread(thread({ id: 'k' }))
    expect(window.localStorage.getItem(threadMirrorKey('k'))).not.toBeNull()
    expect(window.localStorage.getItem(indexKey(ROOT, 'paper.pdf'))).not.toBeNull()
  })
})

describe('host-backed load/save', () => {
  it('restores the host threads and refreshes the local mirror', async () => {
    const { api } = fakeApi([thread({ id: 'h1' }), thread({ id: 'h2', turns: [{ id: 'q', kind: 'question', text: '第二条线' }] })])
    const result = await loadThreads(api, ROOT, 'paper.pdf')
    expect(result.source).toBe('host')
    expect(result.threads.map((t) => t.id).sort()).toEqual(['h1', 'h2'])
    // The host answer is mirrored, so the next open paints instantly.
    expect(loadMirror(ROOT, 'paper.pdf').threads).toHaveLength(2)
  })

  it('prefers the previously active line when it still exists', async () => {
    saveMirrorThread(thread({ id: 'second' }))
    saveMirrorActive(ROOT, 'paper.pdf', 'second')
    const { api } = fakeApi([thread({ id: 'first' }), thread({ id: 'second' })])
    const result = await loadThreads(api, ROOT, 'paper.pdf')
    expect(result.activeId).toBe('second')
  })

  it('falls back to the local mirror when the host has nothing', async () => {
    saveMirrorThread(thread({ id: 'local' }))
    const { api } = fakeApi([])
    const result = await loadThreads(api, ROOT, 'paper.pdf')
    expect(result.source).toBe('mirror')
    expect(result.threads[0]!.id).toBe('local')
  })

  it('falls back to the local mirror when the host request fails', async () => {
    saveMirrorThread(thread({ id: 'local' }))
    const { api } = fakeApi([], false)
    const result = await loadThreads(api, ROOT, 'paper.pdf')
    expect(result.source).toBe('mirror')
  })

  it('reports nothing when neither layer has a thread', async () => {
    const { api } = fakeApi([])
    const result = await loadThreads(api, ROOT, 'never-seen.pdf')
    expect(result.source).toBe('none')
    expect(result.threads).toEqual([])
  })

  it('saves to both layers and reports the host verdict', async () => {
    const { api, calls } = fakeApi([])
    expect(await saveThread(api, ROOT, thread())).toBe(true)
    expect(calls.saves).toHaveLength(1)
    expect(loadMirror(ROOT, 'paper.pdf').threads).toHaveLength(1)

    const failing = fakeApi([], false)
    expect(await saveThread(failing.api, ROOT, thread())).toBe(false)
  })

  it('never writes an empty or id-less thread', async () => {
    const { api, calls } = fakeApi([])
    expect(await saveThreadHost(api, ROOT, thread({ turns: [] }))).toBe(false)
    expect(await saveThreadHost(api, ROOT, thread({ id: '' }))).toBe(false)
    expect(calls.saves).toHaveLength(0)
  })

  it('renames one line in both layers', async () => {
    const { api, calls } = fakeApi([])
    expect(await renameThread(api, ROOT, thread({ id: 'r1' }), '综述主线')).toBe(true)
    expect(calls.renames).toEqual([{ id: 'r1', title: '综述主线' }])
    expect(loadMirror(ROOT, 'paper.pdf').threads[0]!.title).toBe('综述主线')
  })

  it('removes one line from both layers, leaving siblings', async () => {
    saveMirrorThread(thread({ id: 'keep' }))
    saveMirrorThread(thread({ id: 'drop' }))
    const { api, calls } = fakeApi([])
    await removeThreadEverywhere(api, ROOT, thread({ id: 'drop' }))
    expect(calls.removes).toEqual([{ id: 'drop' }])
    expect(loadMirror(ROOT, 'paper.pdf').threads.map((t) => t.id)).toEqual(['keep'])
  })

  it('removes every line of a document at once', async () => {
    saveMirrorThread(thread({ id: 'a1' }))
    saveMirrorThread(thread({ id: 'a2' }))
    const { api, calls } = fakeApi([])
    await removeDocumentThreads(api, ROOT, 'paper.pdf')
    expect(calls.removes).toEqual([{ selected: 'paper.pdf' }])
    expect(loadMirror(ROOT, 'paper.pdf').threads).toHaveLength(0)
  })

  it('removes from the mirror even when the host call rejects', async () => {
    saveMirrorThread(thread({ id: 'x' }))
    const api: ChatHostApi = {
      chatList: async () => ({ ok: false }),
      chatSave: async () => ({ ok: false }),
      chatRemove: async () => { throw new Error('offline') },
    }
    await removeDocumentThreads(api, ROOT, 'paper.pdf')
    expect(loadMirror(ROOT, 'paper.pdf').threads).toHaveLength(0)
  })
})
