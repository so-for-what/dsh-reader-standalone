/**
 * ai-chat-persist: the client half of ask-thread persistence.
 *
 * Two layers, deliberately:
 *
 * 1. **Host store (authoritative, long-term).** `ChatService` keeps threads in
 *    `~/.dsh/storages/dsh-reader/chats-<hash>.json`, so a conversation survives
 *    a browser-cache clear, a different browser, and months of not opening the
 *    paper — and a document may own **several** threads at once. The async
 *    helpers here talk to it through `/dsh-reader/chats`.
 * 2. **localStorage mirror (instant, best-effort).** The same threads are also
 *    written locally, so opening a dialog paints the previous conversation
 *    immediately (before the host round-trip lands) and a failed request still
 *    leaves the threads recoverable on this machine. The mirror also remembers
 *    *which* thread of a document was last active.
 *
 * The pure parse/trim helpers stay exported and DOM-free so vitest can exercise
 * the size policy without a browser.
 * @module dsh-reader/client/ai-chat-persist
 */

import type { ChatThread } from '../core/chat-history.ts'
import { parseThread, trimThread } from '../core/chat-history.ts'

/** One persisted ask thread (kept as an alias for existing call sites/tests). */
export type AiChatDraft = ChatThread
export type { AiChatTurn } from '../core/chat-history.ts'

/** localStorage key of the legacy single-slot snapshot (upgrade compatibility). */
export const AI_CHAT_DRAFT_KEY = 'dsh.reader.aiChatDraft'

/** localStorage key prefix of the legacy per-document single-thread mirror. */
export const AI_CHAT_MIRROR_PREFIX = 'dsh.reader.aiChat.'

/** localStorage key prefix of one mirrored thread, by thread id. */
export const AI_CHAT_THREAD_PREFIX = 'dsh.reader.aiChatThread.'

/** localStorage key prefix of one document's thread index (ids + active id). */
export const AI_CHAT_INDEX_PREFIX = 'dsh.reader.aiChatIndex.'

/**
 * Ownership sentinel for the sidebar's `ownedThreadRef`: a document switch has
 * just cleared the visible turns, so any turns the save effect still sees in
 * the same render batch are the *previous* paper's leftovers and must not be
 * re-claimed by the newly selected document. A real document key is
 * `<root>\0<selected>`, so this value can never collide with one.
 */
export const THREAD_SWITCHED = '\u0000switched'

/**
 * Ownership sentinel meaning "these turns are a brand-new conversation that has
 * not been given an id yet". The sidebar commits the round first (so the user
 * sees their own words while the model works) and mints the id at that moment;
 * until then the turns are not addressable in the store.
 */
export const THREAD_UNSAVED = '\u0000unsaved'

/** In-memory fallback so the helpers work without a real DOM (tests). */
const memoryStore = new Map<string, string>()

function rawGet(key: string): string | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) return window.localStorage.getItem(key)
  } catch { /* fall back */ }
  return memoryStore.get(key) ?? null
}

function rawSet(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      window.localStorage.setItem(key, value)
      return
    }
  } catch { /* fall back — quota or privacy mode */ }
  memoryStore.set(key, value)
}

function rawRemove(key: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      window.localStorage.removeItem(key)
      return
    }
  } catch { /* fall back */ }
  memoryStore.delete(key)
}

/** Keep only the tail of a thread when it exceeds the size budget. */
export function trimDraft(draft: AiChatDraft): AiChatDraft {
  return trimThread(draft)
}

/** Parse a stored thread; malformed / wrong shape → null. */
export function parseAiChatDraft(raw: string | null, fallbackId = ''): AiChatDraft | null {
  if (raw === null || raw === '') return null
  try {
    return parseThread(JSON.parse(raw) as unknown, fallbackId)
  } catch {
    return null
  }
}

/** The localStorage key of one document's thread index. */
export function indexKey(root: string, selected: string): string {
  return `${AI_CHAT_INDEX_PREFIX}${root}\u0000${selected}`
}

/** The legacy per-document mirror key (single thread, pre-multi-thread builds). */
export function mirrorKey(root: string, selected: string): string {
  return `${AI_CHAT_MIRROR_PREFIX}${root}\u0000${selected}`
}

/** The localStorage key of one mirrored thread. */
export function threadMirrorKey(id: string): string {
  return `${AI_CHAT_THREAD_PREFIX}${id}`
}

/** What one document's local mirror knows: which threads, and which is active. */
interface MirrorIndex {
  ids: string[]
  activeId: string
}

function parseIndex(raw: string | null): MirrorIndex | null {
  if (raw === null || raw === '') return null
  try {
    const parsed = JSON.parse(raw) as Partial<MirrorIndex> & Record<string, unknown>
    if (typeof parsed !== 'object' || parsed === null) return null
    const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((id): id is string => typeof id === 'string') : []
    const activeId = typeof parsed.activeId === 'string' ? parsed.activeId : ''
    return { ids, activeId }
  } catch {
    return null
  }
}

/**
 * Every thread mirrored for one document, plus the id that was active. Falls
 * back to the legacy single-thread keys so an upgrade keeps the conversation
 * the user already had.
 */
export function loadMirror(root: string, selected: string): { threads: ChatThread[]; activeId: string } {
  const index = parseIndex(rawGet(indexKey(root, selected)))
  const threads: ChatThread[] = []
  if (index !== null) {
    for (const id of index.ids) {
      const thread = parseAiChatDraft(rawGet(threadMirrorKey(id)), id)
      if (thread !== null) threads.push(thread)
    }
  }
  if (threads.length > 0) return { threads, activeId: index?.activeId !== undefined && index.activeId !== '' ? index.activeId : threads[0]!.id }

  // Legacy upgrade path: one thread per document, stored under the document.
  const legacy = parseAiChatDraft(rawGet(mirrorKey(root, selected)))
  if (legacy !== null && legacy.turns.length > 0) return { threads: [legacy], activeId: legacy.id }
  const slot = parseAiChatDraft(rawGet(AI_CHAT_DRAFT_KEY))
  if (slot !== null && slot.turns.length > 0 && slot.root === root && slot.selected === selected) {
    return { threads: [slot], activeId: slot.id }
  }
  return { threads: [], activeId: '' }
}

/** Write one thread to the local mirror and record it in its document index. */
export function saveMirrorThread(thread: ChatThread): void {
  try {
    rawSet(threadMirrorKey(thread.id), JSON.stringify(trimThread(thread)))
    const key = indexKey(thread.root, thread.selected)
    const index = parseIndex(rawGet(key)) ?? { ids: [], activeId: '' }
    const ids = index.ids.includes(thread.id) ? index.ids : [...index.ids, thread.id]
    rawSet(key, JSON.stringify({ ids, activeId: thread.id }))
  } catch { /* non-fatal: the dialog keeps working for this session */ }
}

/** Remember which thread of one document is active. */
export function saveMirrorActive(root: string, selected: string, id: string): void {
  try {
    const key = indexKey(root, selected)
    const index = parseIndex(rawGet(key)) ?? { ids: [], activeId: '' }
    rawSet(key, JSON.stringify({ ids: index.ids.includes(id) ? index.ids : [...index.ids, id], activeId: id }))
  } catch { /* non-fatal */ }
}

/** Drop one thread from the local mirror. */
export function clearMirrorThread(root: string, selected: string, id: string): void {
  try {
    rawRemove(threadMirrorKey(id))
    const key = indexKey(root, selected)
    const index = parseIndex(rawGet(key))
    const ids = (index?.ids ?? []).filter((entry) => entry !== id)
    if (ids.length === 0) {
      rawRemove(key)
      return
    }
    const activeId = index?.activeId === id || index?.activeId === undefined || index.activeId === ''
      ? ids[ids.length - 1]!
      : index.activeId
    rawSet(key, JSON.stringify({ ids, activeId }))
  } catch { /* non-fatal */ }
}

/** Drop every mirrored thread of one document (and its legacy keys). */
export function clearMirrorDocument(root: string, selected: string): void {
  try {
    const index = parseIndex(rawGet(indexKey(root, selected)))
    for (const id of index?.ids ?? []) rawRemove(threadMirrorKey(id))
    rawRemove(indexKey(root, selected))
    rawRemove(mirrorKey(root, selected))
    const slot = parseAiChatDraft(rawGet(AI_CHAT_DRAFT_KEY))
    if (slot !== null && slot.root === root && slot.selected === selected) rawRemove(AI_CHAT_DRAFT_KEY)
  } catch { /* non-fatal */ }
}

/**
 * Legacy-compatible single-thread accessors (kept so older call sites and tests
 * keep working): they read / write the document's active mirrored thread.
 */
export function loadAiChatDraft(root?: string, selected?: string): AiChatDraft | null {
  if (root !== undefined && selected !== undefined && root !== '' && selected !== '') {
    const mirror = loadMirror(root, selected)
    return mirror.threads.find((thread) => thread.id === mirror.activeId) ?? mirror.threads[0] ?? null
  }
  return parseAiChatDraft(rawGet(AI_CHAT_DRAFT_KEY))
}

/** Persist one thread to the instant mirror (best-effort). */
export function saveAiChatDraft(draft: AiChatDraft): void {
  saveMirrorThread(draft)
  try {
    rawSet(AI_CHAT_DRAFT_KEY, JSON.stringify(trimThread(draft)))
  } catch { /* non-fatal */ }
}

/** Drop one document's mirrored threads (“reset context”). */
export function clearAiChatDraft(root?: string, selected?: string): void {
  if (root !== undefined && selected !== undefined && root !== '' && selected !== '') {
    clearMirrorDocument(root, selected)
    return
  }
  try {
    rawRemove(AI_CHAT_DRAFT_KEY)
  } catch { /* non-fatal */ }
}

// ─── host-backed layer ──────────────────────────────────────────────────────

/**
 * The slice of ReaderApi this module needs. Structural (not the class itself) so
 * tests can pass a fake without constructing a real transport.
 */
export interface ChatHostApi {
  chatList: (cwd: string, selected?: string) => Promise<{ ok: boolean; value?: { threads: ChatThread[] } }>
  chatSave: (cwd: string, thread: ChatThread) => Promise<{ ok: boolean; value?: { thread: ChatThread | null } }>
  chatRename?: (cwd: string, id: string, title: string) => Promise<{ ok: boolean; value?: { thread: ChatThread | null } }>
  chatRemove?: (cwd: string, target: { id?: string; selected?: string }) => Promise<{ ok: boolean; value?: { removed: number } }>
}

/** One document's threads plus which one was active, and where they came from. */
export interface LoadedThreads {
  threads: ChatThread[]
  activeId: string
  source: 'host' | 'mirror' | 'none'
}

/**
 * Load one document's threads: host first (long-term, shared across browsers)
 * and the local mirror as a fallback. The host answer refreshes the mirror, and
 * the previously active thread is preferred so reopening lands the user back in
 * the conversation they were in.
 */
export async function loadThreads(api: ChatHostApi, cwd: string, selected: string): Promise<LoadedThreads> {
  const mirror = loadMirror(cwd, selected)
  try {
    const result = await api.chatList(cwd, selected)
    const host = result.ok && result.value !== undefined ? result.value.threads : []
    const usable = host.filter((thread) => thread.turns.length > 0)
    if (usable.length > 0) {
      for (const thread of usable) saveMirrorThread(thread)
      const activeId = usable.some((thread) => thread.id === mirror.activeId) ? mirror.activeId : usable[0]!.id
      saveMirrorActive(cwd, selected, activeId)
      return { threads: usable, activeId, source: 'host' }
    }
  } catch { /* fall through to the mirror */ }
  if (mirror.threads.length > 0) return { ...mirror, source: 'mirror' }
  return { threads: [], activeId: '', source: 'none' }
}

/**
 * Persist one thread to the host store (the mirror is written separately, and
 * synchronously, on every change). Returns whether the host accepted the write —
 * a `false` means the thread is only in this browser, which the UI surfaces so a
 * "valuable conversation" is never silently believed to be safe.
 *
 * Network-side and therefore **not** meant to run per streamed chunk: the
 * sidebar debounces this call (see the save effect in `AiSidebar`) because a
 * streaming answer mutates the thread dozens of times a second.
 */
export async function saveThreadHost(api: ChatHostApi, cwd: string, thread: ChatThread): Promise<boolean> {
  if (thread.turns.length === 0 || thread.selected === '' || thread.id === '') return false
  try {
    const result = await api.chatSave(cwd, trimThread(thread))
    return result.ok
  } catch {
    return false
  }
}

/** Persist one thread to both layers. */
export async function saveThread(api: ChatHostApi, cwd: string, thread: ChatThread): Promise<boolean> {
  if (thread.turns.length === 0 || thread.selected === '' || thread.id === '') return false
  saveMirrorThread(thread)
  return saveThreadHost(api, cwd, thread)
}

/** Rename one thread in both layers. */
export async function renameThread(api: ChatHostApi, cwd: string, thread: ChatThread, title: string): Promise<boolean> {
  saveMirrorThread({ ...thread, title })
  try {
    const result = await api.chatRename?.(cwd, thread.id, title)
    return result?.ok ?? false
  } catch {
    return false
  }
}

/** Drop one thread from both layers. */
export async function removeThreadEverywhere(api: ChatHostApi, cwd: string, thread: ChatThread): Promise<void> {
  clearMirrorThread(thread.root, thread.selected, thread.id)
  try {
    await api.chatRemove?.(cwd, { id: thread.id })
  } catch { /* mirror is already cleared */ }
}

/** Drop every thread of one document from both layers. */
export async function removeDocumentThreads(api: ChatHostApi, cwd: string, selected: string): Promise<void> {
  clearMirrorDocument(cwd, selected)
  try {
    await api.chatRemove?.(cwd, { selected })
  } catch { /* mirror is already cleared */ }
}
