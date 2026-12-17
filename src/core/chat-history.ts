/**
 * Chat-history pure helpers (shared by the host store and the client cache).
 *
 * Conversations are preserved **per document, and a document may hold several
 * of them**: asking about paper B never overwrites the thread you built on
 * paper A, and within one paper you can keep a long survey thread alongside a
 * focused thread on one equation — each resumable days later.
 *
 * A thread is keyed by its own stable `id` (not by the document path), which is
 * what lets one document own many threads. Every thread still carries the
 * `selected` document it belongs to, so the sidebar can show just the threads
 * of the paper currently open. Files written by an earlier version (one thread
 * per document, keyed by the document path, without an `id`) are upgraded on
 * read — their existing key becomes the thread id, so nothing is lost.
 *
 * Everything here is pure (ids are injected, not generated) so it is
 * unit-testable without a DOM.
 * @module dsh-reader/core/chat-history
 */

/** A single chat turn (source quote, question, or streamed answer). */
export interface AiChatTurn {
  id: string
  kind: 'scope' | 'question' | 'answer'
  text: string
}

/**
 * One persisted ask thread, belonging to one document of one workspace. A
 * document may own several threads; `id` distinguishes them.
 */
export interface ChatThread {
  /** Stable unique thread id (the file's map key). */
  id: string
  /** workspace root the thread belongs to. */
  root: string
  /** the document (relative path) the thread was asked about. */
  selected: string
  /** selected model key ("provider\0model"); restored when still available. */
  modelKey: string
  /** translation target language. */
  targetLang: 'zh' | 'en'
  /** the conversation turns, in order. */
  turns: AiChatTurn[]
  /**
   * The "thinking intensity" (reasoning effort) chosen for this thread, when
   * one was picked; absent = the model/provider default. Restored with the
   * thread so a reopen keeps the same depth setting.
   */
  reasoningEffort?: string
  /** Epoch ms of the last write (set by the store; used to sort the list). */
  updatedAt?: number
  /** User-given name; when absent the list falls back to `threadTitle`. */
  title?: string
}

/**
 * The persisted per-workspace chat file: threads keyed by their own id, so a
 * single document may own any number of them.
 */
export interface ChatFile {
  threads: Record<string, ChatThread>
}

/** Cap on how many complete turns a thread keeps when it grows very large. */
export const CHAT_TURN_CAP = 200

/** Guard: total thread chars above this are folded to recent turns. */
export const CHAT_MAX_CHARS = 2_000_000

/** Cap on how many threads one workspace may keep in total. */
export const CHAT_THREAD_CAP = 500

/** Cap on how many threads a single document may keep. */
export const CHAT_DOC_THREAD_CAP = 50

/**
 * Mint a stable thread id. Pure: the clock and randomness are injected so tests
 * can assert on the exact shape.
 */
export function newThreadId(nowMs: number, rand: number): string {
  const stamp = Math.floor(nowMs).toString(36)
  const noise = Math.floor(Math.abs(rand) * 0x7fffffff).toString(36).padStart(6, '0').slice(-6)
  return `t-${stamp}-${noise}`
}

/** Index of the largest "scope" turn, or -1 when there is none. */
function findHeaviestScope(turns: AiChatTurn[]): number {
  let best = -1
  let bestLen = 0
  for (let i = 0; i < turns.length; i += 1) {
    if (turns[i].kind !== 'scope') continue
    if (turns[i].text.length > bestLen) { bestLen = turns[i].text.length; best = i }
  }
  return best
}

/**
 * Keep only the tail of a thread when it would exceed the budget: the source
 * quote turns are dropped first (heaviest, least needed for follow-ups), then
 * the oldest turns — always keeping the recent Q/A rounds so a follow-up asked
 * months later still has context. Returns the input unchanged when it fits.
 */
export function trimThread(thread: ChatThread): ChatThread {
  let turns = [...thread.turns]
  const total = (): number => turns.reduce((sum, turn) => sum + turn.text.length, 0)
  if (turns.length > CHAT_TURN_CAP || total() > CHAT_MAX_CHARS) {
    while (turns.length > 0) {
      if (total() <= CHAT_MAX_CHARS) break
      const scopeIdx = findHeaviestScope(turns)
      if (scopeIdx !== -1) { turns.splice(scopeIdx, 1); continue }
      turns.shift()
    }
    while (turns.length > CHAT_TURN_CAP) turns.shift()
  }
  return turns.length === thread.turns.length ? thread : { ...thread, turns }
}

/** Parse one stored turn; malformed entries → null. */
function parseTurn(item: unknown): AiChatTurn | null {
  if (typeof item !== 'object' || item === null) return null
  const t = item as Partial<AiChatTurn> & Record<string, unknown>
  if (typeof t.id !== 'string') return null
  if (t.kind !== 'scope' && t.kind !== 'question' && t.kind !== 'answer') return null
  if (typeof t.text !== 'string') return null
  return { id: t.id, kind: t.kind, text: t.text }
}

/**
 * Parse one stored thread; malformed / wrong shape → null. `fallbackId` is the
 * map key the thread was stored under — a legacy file has no `id` field, and its
 * key (the document path) is adopted as the id so old archives keep working.
 */
export function parseThread(value: unknown, fallbackId = ''): ChatThread | null {
  if (typeof value !== 'object' || value === null) return null
  const parsed = value as Partial<ChatThread> & Record<string, unknown>
  if (typeof parsed.selected !== 'string' || parsed.selected === '') return null
  if (!Array.isArray(parsed.turns)) return null
  const stored = typeof parsed.id === 'string' && parsed.id !== '' ? parsed.id : fallbackId
  if (stored === '') return null
  const turns: AiChatTurn[] = []
  for (const item of parsed.turns as unknown[]) {
    const turn = parseTurn(item)
    if (turn !== null) turns.push(turn)
  }
  return {
    id: stored,
    root: typeof parsed.root === 'string' ? parsed.root : '',
    selected: parsed.selected,
    modelKey: typeof parsed.modelKey === 'string' ? parsed.modelKey : '',
    targetLang: parsed.targetLang === 'en' ? 'en' : 'zh',
    turns,
    ...(typeof parsed.reasoningEffort === 'string' && parsed.reasoningEffort !== ''
      ? { reasoningEffort: parsed.reasoningEffort }
      : {}),
    ...(typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
      ? { updatedAt: parsed.updatedAt }
      : {}),
    ...(typeof parsed.title === 'string' && parsed.title !== '' ? { title: parsed.title } : {}),
  }
}

/** Parse the persisted chat file; unreadable / malformed → an empty file. */
export function parseChatFile(raw: string | null): ChatFile {
  if (raw === null || raw === '') return { threads: {} }
  try {
    const parsed = JSON.parse(raw) as Partial<ChatFile> & Record<string, unknown>
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.threads !== 'object' || parsed.threads === null) {
      return { threads: {} }
    }
    const threads: Record<string, ChatThread> = {}
    for (const [key, value] of Object.entries(parsed.threads as Record<string, unknown>)) {
      const thread = parseThread(value, key)
      if (thread !== null) threads[thread.id] = thread
    }
    return { threads }
  } catch {
    return { threads: {} }
  }
}

/**
 * Insert or replace one thread (by id), enforcing both caps: the per-document
 * cap and the per-workspace cap drop the least recently updated entries. Pure.
 */
export function upsertThread(file: ChatFile, thread: ChatThread, nowMs: number): ChatFile {
  const next = { ...thread, updatedAt: nowMs }
  const threads: Record<string, ChatThread> = { ...file.threads, [thread.id]: next }
  const dropOldest = (candidates: string[], keep: number): void => {
    if (candidates.length <= keep) return
    candidates
      .sort((a, b) => (threads[a]?.updatedAt ?? 0) - (threads[b]?.updatedAt ?? 0))
      .slice(0, candidates.length - keep)
      .forEach((stale) => { delete threads[stale] })
  }
  // The document owning the thread just written is protected from its own cap
  // trim, so the write the user is performing is never the one evicted.
  dropOldest(
    Object.keys(threads).filter((id) => threads[id]?.selected === thread.selected),
    CHAT_DOC_THREAD_CAP,
  )
  dropOldest(Object.keys(threads), CHAT_THREAD_CAP)
  return { threads }
}

/** Remove one thread by id; returns the next file and whether it existed. */
export function removeThread(file: ChatFile, id: string): { file: ChatFile; removed: boolean } {
  if (file.threads[id] === undefined) return { file, removed: false }
  const threads = { ...file.threads }
  delete threads[id]
  return { file: { threads }, removed: true }
}

/** Remove every thread of one document; returns the next file and the count. */
export function removeThreadsForDocument(file: ChatFile, selected: string): { file: ChatFile; removed: number } {
  const threads = { ...file.threads }
  let removed = 0
  for (const [id, thread] of Object.entries(threads)) {
    if (thread.selected !== selected) continue
    delete threads[id]
    removed += 1
  }
  return removed === 0 ? { file, removed: 0 } : { file: { threads }, removed }
}

/** Every thread, or only one document's, most recently updated first. */
export function listThreads(file: ChatFile, selected?: string): ChatThread[] {
  const all = Object.values(file.threads)
  const scoped = selected === undefined ? all : all.filter((thread) => thread.selected === selected)
  return scoped.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}

/**
 * A short single-line title for a thread: the user's own name when they gave
 * one, else its first question (or first answer), so a stored conversation is
 * recognizable without opening it.
 */
export function threadTitle(thread: ChatThread, maxLen = 60): string {
  if (thread.title !== undefined && thread.title.trim() !== '') return thread.title.trim()
  const source = thread.turns.find((turn) => turn.kind === 'question')
    ?? thread.turns.find((turn) => turn.kind === 'answer')
  const base = source?.text ?? thread.selected
  const flat = base.replace(/\s+/g, ' ').trim()
  if (flat === '') return thread.selected
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat
}

/** How many Q/A rounds a thread holds (drives the “已恢复 N 轮对话” hint). */
export function countRounds(thread: ChatThread): number {
  return thread.turns.filter((turn) => turn.kind === 'question').length
}

/** One ask round as it arrives from a background run. */
export interface AskRunRound {
  /** The answer turn the deltas belong to (minted by the client when it ran). */
  answerTurnId: string
  /** Source text the round was asked about (the scope turn's body). */
  text: string
  /** The user's question, when the round asked one. */
  question?: string
  /** The answer so far (still growing while the run streams). */
  answer: string
}

/**
 * Fold one background ask run into a thread's turns.
 *
 * Two shapes matter: the common one is a round the panel already committed (the
 * answer turn exists and only its text grows), and the recovered one is a run
 * that finished while the panel was closed — its round was never saved, so the
 * turns have to be reconstructed from the run itself (the request carries the
 * source text and the question).
 *
 * Returns the *same* array when nothing changed, so the caller can hand it to
 * React state without triggering a render per identical frame.
 */
export function mergeAskRun(
  turns: readonly AiChatTurn[],
  round: AskRunRound,
  mintId: () => string,
): AiChatTurn[] {
  const index = turns.findIndex((turn) => turn.id === round.answerTurnId)
  if (index >= 0) {
    const current = turns[index]!
    if (current.text === round.answer && current.kind === 'answer') return turns as AiChatTurn[]
    const next = turns.slice()
    next[index] = { ...current, kind: 'answer', text: round.answer }
    return next
  }
  const rebuilt: AiChatTurn[] = [{ id: mintId(), kind: 'scope', text: round.text }]
  if (round.question !== undefined && round.question.trim() !== '') {
    rebuilt.push({ id: mintId(), kind: 'question', text: round.question })
  }
  rebuilt.push({ id: round.answerTurnId, kind: 'answer', text: round.answer })
  return [...turns, ...rebuilt]
}

/** What the newest round of a thread needs to be run again. */
export interface RecoverableRound {
  /** The answer turn the round produced (re-streamed in place). */
  answerTurnId: string
  /** The passage the round was asked about. */
  text: string
  /** The user's question, when the round asked one. */
  question?: string
  mode: 'elaborate' | 'question'
}

/**
 * Recover the newest round of a thread from the turns themselves.
 *
 * This is what makes 重新生成 work for a conversation the host has no record of:
 * rounds from before the run became a job, and rounds whose run never started
 * (a rejected request). The passage and the question are both in the thread; the
 * original *scope label* is not, so a re-run asks with the passage itself and no
 * scope wording — the text is the same either way.
 *
 * Returns null when the thread has no round to repeat.
 */
export function lastRoundOf(turns: readonly AiChatTurn[]): RecoverableRound | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn?.kind !== 'answer') continue
    // Walk back to this round's leading scope turn (the nearest one above it).
    let start = index - 1
    while (start >= 0 && turns[start]?.kind !== 'scope') start -= 1
    const scope = start >= 0 ? turns[start] : undefined
    // The question turn, when the round asked one (kind 'question'), sits
    // between the scope turn and the answer.
    const questionTurn = turns.slice(Math.max(start, 0), index).find((turn) => turn.kind === 'question')
    return {
      answerTurnId: turn.id,
      text: scope?.text ?? '',
      ...(questionTurn !== undefined ? { question: questionTurn.text } : {}),
      mode: questionTurn !== undefined ? 'question' : 'elaborate',
    }
  }
  return null
}

/**
 * The source passage of the newest round in a thread ('' when there is none).
 *
 * A follow-up question in an existing conversation is a question about the same
 * passage — the one the previous round was asked on. Keeping that passage
 * recoverable is what lets "选段" survive reopening the panel (the live in-page
 * selection is long gone by then), instead of leaving the run button disabled
 * with nothing to explain itself.
 */
export function lastRoundText(turns: readonly AiChatTurn[]): string {
  // Walk the scope turns newest-first and take the newest *usable* one: a round
  // whose passage came out blank (an extraction that failed) must not cost the
  // user the passage an earlier round already carried.
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn?.kind !== 'scope') continue
    if (turn.text.trim() !== '') return turn.text
  }
  return ''
}
