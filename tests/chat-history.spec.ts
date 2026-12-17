/**
 * Chat-history tests — the promises this feature makes:
 *
 * 1. **Per document.** Every paper keeps its own conversations, so questioning
 *    paper B never discards the thread built on paper A.
 * 2. **Several lines per document.** One paper can hold many conversations at
 *    once (a long survey thread next to a focused thread on one equation), each
 *    resumable independently.
 * 3. **Long term.** Threads live in a per-workspace file on disk, so they come
 *    back after a browser-cache clear, in another browser, or days later.
 *
 * The pure helpers (id / trim / parse / upsert / caps / listing) and the gated
 * store are both exercised; each run uses a fresh temp workspace.
 * @module dsh-reader/tests/chat-history
 */

import {
  createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CHAT_DOC_THREAD_CAP,
  CHAT_THREAD_CAP,
  CHAT_TURN_CAP,
  countRounds,
  listThreads,
  newThreadId,
  lastRoundOf,
  lastRoundText,
  mergeAskRun,
  parseChatFile,
  parseThread,
  removeThread,
  removeThreadsForDocument,
  threadTitle,
  trimThread,
  upsertThread,
  type ChatThread,
} from '../src/core/chat-history.ts'
import { ChatService } from '../src/host/chats.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

/** Build a thread; `id` defaults to something derived from the document. */
function thread(selected: string, overrides: Partial<ChatThread> = {}): ChatThread {
  return {
    id: overrides.id ?? `id-${selected}`,
    root: '/ws',
    selected,
    modelKey: 'ustc\u0000deepseek-v4-flash',
    targetLang: 'zh',
    turns: [
      { id: 'q1', kind: 'question', text: '力触数据的仿真怎么做？' },
      { id: 'a1', kind: 'answer', text: '主要有物理引擎与学习式两类…' },
    ],
    ...overrides,
  }
}

describe('newThreadId', () => {
  it('mints a stable, unique-looking id from injected inputs', () => {
    const a = newThreadId(1_700_000_000_000, 0.123)
    const b = newThreadId(1_700_000_000_001, 0.456)
    expect(a).toMatch(/^t-[0-9a-z]+-[0-9a-z]+$/)
    expect(a).not.toBe(b)
    expect(newThreadId(1_700_000_000_000, 0.123)).toBe(a) // pure
  })
})

describe('parseThread', () => {
  it('round-trips a valid thread', () => {
    const parsed = parseThread(JSON.parse(JSON.stringify(thread('a.pdf', { reasoningEffort: 'high', title: '仿真综述' }))))
    expect(parsed).not.toBeNull()
    expect(parsed!.id).toBe('id-a.pdf')
    expect(parsed!.selected).toBe('a.pdf')
    expect(parsed!.reasoningEffort).toBe('high')
    expect(parsed!.title).toBe('仿真综述')
    expect(parsed!.turns).toHaveLength(2)
  })

  it('adopts the map key as id for a legacy thread with no id field', () => {
    // Pre-multi-thread files keyed threads by the document path and had no id.
    const parsed = parseThread({ selected: 'old.pdf', turns: [] }, 'old.pdf')
    expect(parsed!.id).toBe('old.pdf')
  })

  it('rejects a thread with neither an id nor a fallback', () => {
    expect(parseThread({ selected: 'a.pdf', turns: [] })).toBeNull()
  })

  it('rejects a thread without a document or turns', () => {
    expect(parseThread(null, 'x')).toBeNull()
    expect(parseThread({ turns: [] }, 'x')).toBeNull()
    expect(parseThread({ selected: '', turns: [] }, 'x')).toBeNull()
    expect(parseThread({ selected: 'a.pdf' }, 'x')).toBeNull()
  })

  it('defaults an absent effort and target lang (older files survive)', () => {
    const parsed = parseThread({ selected: 'a.pdf', turns: [] }, 'x')
    expect(parsed!.reasoningEffort).toBeUndefined()
    expect(parsed!.targetLang).toBe('zh')
    expect(parsed!.modelKey).toBe('')
  })

  it('drops malformed turns but keeps the valid ones', () => {
    const parsed = parseThread({
      selected: 'a.pdf',
      turns: [
        { id: 'x', kind: 'answer' },
        { id: 'y', kind: 'bogus', text: 'nope' },
        { id: 'z', kind: 'question', text: 'ok' },
      ],
    }, 'tid')
    expect(parsed!.turns).toHaveLength(1)
    expect(parsed!.turns[0].id).toBe('z')
  })
})

describe('parseChatFile', () => {
  it('returns an empty file for unreadable input', () => {
    expect(parseChatFile(null)).toEqual({ threads: {} })
    expect(parseChatFile('not json')).toEqual({ threads: {} })
    expect(parseChatFile(JSON.stringify({ threads: 5 }))).toEqual({ threads: {} })
  })

  it('keys threads by their own id, so one document may hold several', () => {
    const file = parseChatFile(JSON.stringify({
      threads: {
        't-1': thread('a.pdf', { id: 't-1' }),
        't-2': thread('a.pdf', { id: 't-2' }),
        't-3': thread('b.pdf', { id: 't-3' }),
      },
    }))
    expect(Object.keys(file.threads).sort()).toEqual(['t-1', 't-2', 't-3'])
    expect(listThreads(file, 'a.pdf')).toHaveLength(2)
  })

  it('upgrades a legacy file (keyed by document, no ids) without losing it', () => {
    const file = parseChatFile(JSON.stringify({
      threads: {
        'papers/a.pdf': { root: '/ws', selected: 'papers/a.pdf', modelKey: 'm', targetLang: 'zh', turns: [{ id: 'q', kind: 'question', text: '旧存档' }] },
      },
    }))
    const only = listThreads(file)
    expect(only).toHaveLength(1)
    expect(only[0]!.id).toBe('papers/a.pdf')
    expect(only[0]!.turns[0]!.text).toBe('旧存档')
  })

  it('skips broken entries but keeps valid ones', () => {
    const file = parseChatFile(JSON.stringify({
      threads: { 't-1': thread('a.pdf', { id: 't-1' }), break: { selected: 'b.pdf' } },
    }))
    expect(Object.keys(file.threads)).toEqual(['t-1'])
  })
})

describe('trimThread', () => {
  it('keeps a small thread intact', () => {
    const original = thread('a.pdf')
    expect(trimThread(original)).toBe(original)
  })

  it('drops the heaviest source quote before the Q/A rounds', () => {
    const trimmed = trimThread(thread('a.pdf', {
      turns: [
        { id: 'huge', kind: 'scope', text: 'x'.repeat(2_500_000) },
        { id: 'q', kind: 'question', text: 'keep me' },
        { id: 'a', kind: 'answer', text: 'keep this too' },
      ],
    }))
    expect(trimmed.turns.some((turn) => turn.kind === 'scope')).toBe(false)
    expect(trimmed.turns.some((turn) => turn.kind === 'question')).toBe(true)
    expect(trimmed.turns.some((turn) => turn.kind === 'answer')).toBe(true)
  })

  it('folds to the turn cap keeping the newest turns', () => {
    const many = Array.from({ length: CHAT_TURN_CAP + 60 }, (_, i) => ({ id: `t${i}`, kind: 'answer' as const, text: `a${i}` }))
    const trimmed = trimThread(thread('a.pdf', { turns: many }))
    expect(trimmed.turns).toHaveLength(CHAT_TURN_CAP)
    expect(trimmed.turns[trimmed.turns.length - 1].text).toBe(`a${CHAT_TURN_CAP + 59}`)
  })
})

describe('upsertThread / removeThread / listing helpers', () => {
  it('inserts one thread per id without touching the others', () => {
    const first = upsertThread({ threads: {} }, thread('a.pdf', { id: 't-1' }), 1000)
    const second = upsertThread(first, thread('b.pdf', { id: 't-2' }), 2000)
    expect(Object.keys(second.threads).sort()).toEqual(['t-1', 't-2'])
    expect(second.threads['t-1']!.updatedAt).toBe(1000)
  })

  it('keeps several threads of the SAME document side by side', () => {
    let file = { threads: {} as Record<string, ChatThread> }
    file = upsertThread(file, thread('a.pdf', { id: 'survey', turns: [{ id: 'q', kind: 'question', text: '整体综述' }] }), 1000)
    file = upsertThread(file, thread('a.pdf', { id: 'focus', turns: [{ id: 'q', kind: 'question', text: '只看公式 3' }] }), 2000)
    const forDoc = listThreads(file, 'a.pdf')
    expect(forDoc).toHaveLength(2)
    expect(forDoc.map((t) => t.id)).toEqual(['focus', 'survey']) // newest first
    expect(forDoc[0]!.turns[0]!.text).toBe('只看公式 3')
    expect(forDoc[1]!.turns[0]!.text).toBe('整体综述')
  })

  it('replaces the same thread id in place', () => {
    const first = upsertThread({ threads: {} }, thread('a.pdf', { id: 't-1' }), 1000)
    const replaced = upsertThread(first, thread('a.pdf', { id: 't-1', turns: [{ id: 'q2', kind: 'question', text: '新问题' }] }), 3000)
    expect(Object.keys(replaced.threads)).toEqual(['t-1'])
    expect(replaced.threads['t-1']!.turns[0]!.text).toBe('新问题')
    expect(replaced.threads['t-1']!.updatedAt).toBe(3000)
  })

  it('caps the number of threads one document may keep', () => {
    let file = { threads: {} as Record<string, ChatThread> }
    for (let i = 0; i < CHAT_DOC_THREAD_CAP + 5; i += 1) {
      file = upsertThread(file, thread('a.pdf', { id: `t-${i}` }), 1000 + i)
    }
    expect(listThreads(file, 'a.pdf')).toHaveLength(CHAT_DOC_THREAD_CAP)
    // The oldest of that document's lines were dropped, the newest kept.
    expect(file.threads['t-0']).toBeUndefined()
    expect(file.threads[`t-${CHAT_DOC_THREAD_CAP + 4}`]).toBeDefined()
  })

  it('evicts the least recently updated thread past the workspace cap', () => {
    let file = { threads: {} as Record<string, ChatThread> }
    for (let i = 0; i < CHAT_THREAD_CAP; i += 1) file = upsertThread(file, thread(`p${i}.pdf`, { id: `t-${i}` }), 1000 + i)
    file = upsertThread(file, thread('newest.pdf', { id: 'newest' }), 999_999)
    expect(Object.keys(file.threads)).toHaveLength(CHAT_THREAD_CAP)
    expect(file.threads['t-0']).toBeUndefined()
    expect(file.threads.newest).toBeDefined()
  })

  it('removes exactly one thread by id', () => {
    let file = { threads: {} as Record<string, ChatThread> }
    file = upsertThread(file, thread('a.pdf', { id: 'keep' }), 1)
    file = upsertThread(file, thread('a.pdf', { id: 'drop' }), 2)
    const gone = removeThread(file, 'drop')
    expect(gone.removed).toBe(true)
    expect(Object.keys(gone.file.threads)).toEqual(['keep'])
    expect(removeThread(gone.file, 'drop').removed).toBe(false)
  })

  it('removes every thread of one document at once', () => {
    let file = { threads: {} as Record<string, ChatThread> }
    file = upsertThread(file, thread('a.pdf', { id: 'a1' }), 1)
    file = upsertThread(file, thread('a.pdf', { id: 'a2' }), 2)
    file = upsertThread(file, thread('b.pdf', { id: 'b1' }), 3)
    const gone = removeThreadsForDocument(file, 'a.pdf')
    expect(gone.removed).toBe(2)
    expect(Object.keys(gone.file.threads)).toEqual(['b1'])
    expect(removeThreadsForDocument(gone.file, 'a.pdf').removed).toBe(0)
  })

  it('lists a workspace\u2019s threads and titles them by question or name', () => {
    let file = { threads: {} as Record<string, ChatThread> }
    file = upsertThread(file, thread('a.pdf', { id: 'a1' }), 1)
    file = upsertThread(file, thread('b.pdf', { id: 'b1' }), 2)
    expect(listThreads(file).map((t) => t.id)).toEqual(['b1', 'a1'])
    expect(threadTitle(thread('a.pdf'))).toBe('力触数据的仿真怎么做？')
    expect(threadTitle(thread('a.pdf', { title: '仿真主线' }))).toBe('仿真主线')
    expect(countRounds(thread('a.pdf'))).toBe(1)
  })

  it('falls back to the document path when a thread has no question', () => {
    expect(threadTitle(thread('a.pdf', { turns: [] }))).toBe('a.pdf')
  })
})

describe('ChatService (per-workspace disk store)', () => {
  let cwd: string
  let other: string
  let service: ChatService
  let storageFile: string
  let otherStorageFile: string

  const storagePathFor = (canonical: string): string => {
    const hash = createHash('sha1').update(canonical).digest('hex').slice(0, 12)
    return path.join(os.homedir(), '.dsh', 'storages', 'dsh-reader', `chats-${hash}.json`)
  }

  beforeAll(async () => {
    cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-chats-')))
    other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-chats-')))
    storageFile = storagePathFor(cwd)
    otherStorageFile = storagePathFor(other)
    const gate: WorkspaceGate = async (c) => ({ ok: true, canonical: await fs.realpath(c) })
    service = new ChatService(gate)
  })

  afterAll(async () => {
    await fs.rm(cwd, { recursive: true, force: true })
    await fs.rm(other, { recursive: true, force: true })
    await fs.rm(storageFile, { force: true })
    await fs.rm(otherStorageFile, { force: true })
  })

  it('has nothing stored before the first write', async () => {
    expect(await service.list(cwd)).toEqual([])
    expect(await service.get(cwd, 'id-a.pdf')).toBeNull()
  })

  it('stores two documents\u2019 threads side by side', async () => {
    await service.put(cwd, thread('a.pdf', { id: 'a1' }))
    await service.put(cwd, thread('b.pdf', { id: 'b1', turns: [{ id: 'qb', kind: 'question', text: 'B 的问题' }] }))

    expect((await service.get(cwd, 'a1'))?.turns[0]!.text).toBe('力触数据的仿真怎么做？')
    expect((await service.get(cwd, 'b1'))?.turns[0]!.text).toBe('B 的问题')
    // Writing B did NOT clobber A — the whole point of the feature.
    expect(await service.list(cwd)).toHaveLength(2)
  })

  it('keeps SEVERAL lines of the same document, independently', async () => {
    await service.put(cwd, thread('a.pdf', {
      id: 'a-survey',
      turns: [{ id: 'q', kind: 'question', text: '这篇综述整体讲了什么' }],
    }))
    await service.put(cwd, thread('a.pdf', {
      id: 'a-formula',
      turns: [{ id: 'q', kind: 'question', text: '公式 3 的符号含义' }],
    }))

    const forDoc = await service.list(cwd, 'a.pdf')
    expect(forDoc).toHaveLength(3) // a1 + the two new lines
    expect(forDoc.map((t) => t.id)).toContain('a-survey')
    expect(forDoc.map((t) => t.id)).toContain('a-formula')
    // Each line keeps its own turns.
    expect((await service.get(cwd, 'a-survey'))?.turns[0]!.text).toBe('这篇综述整体讲了什么')
    expect((await service.get(cwd, 'a-formula'))?.turns[0]!.text).toBe('公式 3 的符号含义')
    // Filtering by document excludes the other paper's threads.
    expect((await service.list(cwd, 'b.pdf')).map((t) => t.id)).toEqual(['b1'])
  })

  it('survives a new service instance (the disk is the source of truth)', async () => {
    const reopened = new ChatService(async (c) => ({ ok: true, canonical: await fs.realpath(c) }))
    const a = await reopened.get(cwd, 'a-survey')
    expect(a).not.toBeNull()
    expect(a!.id).toBe('a-survey')
    expect(a!.updatedAt).toBeGreaterThan(0)
  })

  it('extends one line on a later save (resume and keep asking)', async () => {
    await service.put(cwd, thread('a.pdf', {
      id: 'a-survey',
      turns: [
        { id: 'q1', kind: 'question', text: '这篇综述整体讲了什么' },
        { id: 'a1', kind: 'answer', text: '它梳理了力触感知的学习方法…' },
        { id: 'q2', kind: 'question', text: '那多模态融合的综述呢？' },
        { id: 'a2', kind: 'answer', text: '推荐先看这几篇…' },
      ],
    }))
    const a = await service.get(cwd, 'a-survey')
    expect(a!.turns).toHaveLength(4)
    expect(countRounds(a!)).toBe(2)
    // The sibling line is untouched.
    expect((await service.get(cwd, 'a-formula'))?.turns).toHaveLength(1)
  })

  it('renames one line without touching its turns', async () => {
    const renamed = await service.rename(cwd, 'a-survey', '综述主线')
    expect(renamed?.title).toBe('综述主线')
    expect(renamed?.turns).toHaveLength(4)
    expect(threadTitle((await service.get(cwd, 'a-survey'))!)).toBe('综述主线')
  })

  it('clears one line when saved empty, leaving the others', async () => {
    await service.put(cwd, thread('a.pdf', { id: 'a-formula', turns: [] }))
    expect(await service.get(cwd, 'a-formula')).toBeNull()
    expect(await service.get(cwd, 'a-survey')).not.toBeNull()
  })

  it('removes one line by id and reports whether it existed', async () => {
    expect(await service.remove(cwd, 'a-survey')).toBe(true)
    expect(await service.remove(cwd, 'a-survey')).toBe(false)
    expect(await service.get(cwd, 'a1')).not.toBeNull() // the other line of a.pdf survives
  })

  it('removes every line of one document at once', async () => {
    const removed = await service.removeForDocument(cwd, 'a.pdf')
    expect(removed).toBeGreaterThanOrEqual(1)
    expect(await service.list(cwd, 'a.pdf')).toEqual([])
    expect(await service.list(cwd, 'b.pdf')).toHaveLength(1)
  })

  it('isolates the store per workspace', async () => {
    await service.put(cwd, thread('only-here.pdf', { id: 'solo' }))
    expect(await service.get(other, 'solo')).toBeNull()
    expect(await service.list(other)).toEqual([])
  })

  it('ignores an empty document path or thread id', async () => {
    expect(await service.put(cwd, thread('', { id: 'x' }))).toBeNull()
    expect(await service.put(cwd, thread('a.pdf', { id: '' }))).toBeNull()
    expect(await service.get(cwd, '')).toBeNull()
    expect(await service.remove(cwd, '')).toBe(false)
  })
})

describe('mergeAskRun (a background run folding into its thread)', () => {
  const turns = (): AiChatTurn[] => [
    { id: 's1', kind: 'scope', text: 'old source' },
    { id: 'a1', kind: 'answer', text: 'old answer' },
  ]

  it('grows the answer turn it owns', () => {
    const next = mergeAskRun(turns(), { answerTurnId: 'a1', text: 'source', answer: 'old answer plus more' }, () => 'mint')
    expect(next).toHaveLength(2)
    expect(next[1]).toEqual({ id: 'a1', kind: 'answer', text: 'old answer plus more' })
  })

  it('hands back the very same array when nothing changed (no render loop)', () => {
    const current = turns()
    const next = mergeAskRun(current, { answerTurnId: 'a1', text: 'source', answer: 'old answer' }, () => 'mint')
    expect(next).toBe(current)
  })

  it('rebuilds the round of a run that finished while the panel was closed', () => {
    // The panel never saved this round: the host run is the only record of it.
    const next = mergeAskRun(turns(), {
      answerTurnId: 'a2',
      text: 'the passage it was asked about',
      question: 'what does this mean?',
      answer: 'the recovered answer',
    }, (() => { let n = 0; return () => `m${++n}` })())
    expect(next.map((turn) => [turn.id, turn.kind, turn.text])).toEqual([
      ['s1', 'scope', 'old source'],
      ['a1', 'answer', 'old answer'],
      ['m1', 'scope', 'the passage it was asked about'],
      ['m2', 'question', 'what does this mean?'],
      ['a2', 'answer', 'the recovered answer'],
    ])
  })

  it('omits the question turn for a blank-question (elaborate) round', () => {
    const next = mergeAskRun([], { answerTurnId: 'a3', text: 'passage', answer: 'deep read' }, () => 'mint')
    expect(next.map((turn) => turn.kind)).toEqual(['scope', 'answer'])
  })
})

describe('lastRoundText (what a follow-up continues on)', () => {
  it('returns the newest round\u2019s passage', () => {
    const turns = [
      { id: 's1', kind: 'scope' as const, text: 'first passage' },
      { id: 'a1', kind: 'answer' as const, text: 'first answer' },
      { id: 's2', kind: 'scope' as const, text: 'second passage' },
      { id: 'q2', kind: 'question' as const, text: 'and this?' },
      { id: 'a2', kind: 'answer' as const, text: 'second answer' },
    ]
    expect(lastRoundText(turns)).toBe('second passage')
  })

  it('is empty for a thread with no round yet', () => {
    expect(lastRoundText([])).toBe('')
    expect(lastRoundText([{ id: 'a', kind: 'answer', text: 'orphan' }])).toBe('')
    // A round whose passage is blank is not a source either.
    expect(lastRoundText([{ id: 's', kind: 'scope', text: '   ' }])).toBe('')
  })

  it('falls back to an older round when the newest one is blank', () => {
    const turns = [
      { id: 's1', kind: 'scope' as const, text: 'usable passage' },
      { id: 's2', kind: 'scope' as const, text: '' },
    ]
    expect(lastRoundText(turns)).toBe('usable passage')
  })
})

describe('lastRoundOf (what 重新生成 repeats when the host has no run)', () => {
  it('recovers a question round from its turns', () => {
    const turns = [
      { id: 's1', kind: 'scope' as const, text: 'first' },
      { id: 'a1', kind: 'answer' as const, text: 'first answer' },
      { id: 's2', kind: 'scope' as const, text: '1Shanghai Innovation Institute; 2Agibot.' },
      { id: 'q2', kind: 'question' as const, text: '这是什么单位' },
      { id: 'a2', kind: 'answer' as const, text: '' },
    ]
    expect(lastRoundOf(turns)).toEqual({
      answerTurnId: 'a2',
      text: '1Shanghai Innovation Institute; 2Agibot.',
      question: '这是什么单位',
      mode: 'question',
    })
  })

  it('treats a blank-question round as elaborate', () => {
    const turns = [
      { id: 's1', kind: 'scope' as const, text: 'passage' },
      { id: 'a1', kind: 'answer' as const, text: 'deep read' },
    ]
    expect(lastRoundOf(turns)).toMatchObject({ mode: 'elaborate', answerTurnId: 'a1', text: 'passage' })
    expect(lastRoundOf(turns)?.question).toBeUndefined()
  })

  it('returns null when there is no round to repeat', () => {
    expect(lastRoundOf([])).toBeNull()
    expect(lastRoundOf([{ id: 'q', kind: 'question', text: 'orphan question' }])).toBeNull()
  })

  it('recovers the newest round even when an older one is malformed', () => {
    const turns = [
      { id: 'a0', kind: 'answer' as const, text: 'answer without a scope turn' },
      { id: 's1', kind: 'scope' as const, text: 'passage' },
      { id: 'a1', kind: 'answer' as const, text: 'answer' },
    ]
    expect(lastRoundOf(turns)).toMatchObject({ answerTurnId: 'a1', text: 'passage' })
  })
})
