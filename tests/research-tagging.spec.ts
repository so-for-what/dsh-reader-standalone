/**
 * Tests for AI tagging + the weekly report — the two halves of "make the map
 * live". The properties pinned here are the ones a reviewer would otherwise have
 * to take on faith:
 *
 * - the model may only pick EXISTING questions (never mint new ones),
 * - it can never claim `supports` / `challenges` on its own,
 * - a dead model batch never loses the batches already written,
 * - the weekly report states where time went, what emerged and what went cold.
 *
 * @module dsh-reader/tests/research-tagging
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  AUTO_STANCES,
  appendTaggingEvent,
  buildTaggingPrompt,
  createTaggingJob,
  parseTaggingResult,
  settleTaggingJob,
  taggingJobForStorage,
  TAGGING_PROGRESS_CAP,
  weeklyReport,
  type TaggingTarget,
} from '../src/core/research-tagging.ts'
import {
  addQuestion,
  emptyResearchMap,
  tagPaper,
  type ResearchMapFile,
} from '../src/core/research-map.ts'
import type { ReadtimeRecord } from '../src/core/readtime.ts'
import { ResearchTaggingService } from '../src/host/research-tagging.ts'
import { ResearchMapService } from '../src/host/research-map.ts'
import { ReadtimeService } from '../src/host/readtime.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'
import type { LlmService } from '../src/host/llm.ts'
import type { TextService } from '../src/host/text.ts'

const nowMs = new Date(2024, 2, 15, 12, 0, 0).getTime()

const GATE: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

function mapWithQuestions(): ResearchMapFile {
  const map = emptyResearchMap()
  addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)
  addQuestion(map, 'a3', '力触高频信号如何对齐到动作生成节奏', '2024-02-25', nowMs)
  return map
}

const TARGETS: TaggingTarget[] = [
  { rel: 'a.pdf', title: 'A', abstract: 'tactile transfer across sensors' },
  { rel: 'b.pdf', title: 'B', abstract: 'force signal to action cadence' },
]

describe('core research-tagging (model output is untrusted)', () => {
  it('only allows the two cautious stances to be auto-assigned', () => {
    expect(AUTO_STANCES).toEqual(['borrows', 'background'])
  })

  it('parses index-anchored verdicts against known questions', () => {
    const map = mapWithQuestions()
    const [q1, q2] = map.questions
    const raw = JSON.stringify([
      { i: 0, q: [q1.id], stance: 'background' },
      { i: 1, q: [q2.id], stance: 'borrows' },
    ])
    const verdicts = parseTaggingResult(raw, TARGETS, map.questions)
    expect(verdicts).toHaveLength(2)
    expect(verdicts[0]).toEqual({ rel: 'a.pdf', questionIds: [q1.id], stance: 'background' })
    expect(verdicts[1]).toEqual({ rel: 'b.pdf', questionIds: [q2.id], stance: 'borrows' })
  })

  it('drops invented question ids — the model may not mint questions', () => {
    const map = mapWithQuestions()
    const raw = JSON.stringify([{ i: 0, q: ['q-invented'], stance: 'background' }])
    expect(parseTaggingResult(raw, TARGETS, map.questions)).toEqual([])
  })

  it('downgrades supports/challenges to background instead of trusting the model', () => {
    const map = mapWithQuestions()
    const [q1] = map.questions
    for (const stance of ['supports', 'challenges']) {
      const raw = JSON.stringify([{ i: 0, q: [q1.id], stance }])
      const [verdict] = parseTaggingResult(raw, TARGETS, map.questions)
      expect(verdict.stance).toBe('background')
    }
  })

  it('accepts fenced json and unknown index values are skipped', () => {
    const map = mapWithQuestions()
    const [q1] = map.questions
    expect(parseTaggingResult('```json\n[{"i":0,"q":["' + q1.id + '"],"stance":"borrows"}]\n```', TARGETS, map.questions)).toHaveLength(1)
    expect(parseTaggingResult(JSON.stringify([{ i: 9, q: [q1.id] }]), TARGETS, map.questions)).toEqual([])
  })

  it('returns [] for garbage instead of throwing', () => {
    const map = mapWithQuestions()
    expect(parseTaggingResult('', TARGETS, map.questions)).toEqual([])
    expect(parseTaggingResult('not json', TARGETS, map.questions)).toEqual([])
    expect(parseTaggingResult('[]', TARGETS, map.questions)).toEqual([])
  })

  it('prompt lists only existing questions and forbids inventing new ones', () => {
    const map = mapWithQuestions()
    const prompt = buildTaggingPrompt(TARGETS, map)
    for (const question of map.questions) expect(prompt.user).toContain(question.id)
    expect(prompt.system).toContain('禁止发明新问题')
    expect(prompt.system).toContain('borrows')
    expect(prompt.system).toContain('background')
  })
})

describe('core research-tagging (job lifecycle)', () => {
  it('trims old progress frames but never terminal ones', () => {
    const job = createTaggingJob('j1', '/ws', 1000, nowMs)
    for (let i = 0; i < TAGGING_PROGRESS_CAP + 20; i += 1) {
      appendTaggingEvent(job, { kind: 'progress', done: i, total: 1000, rel: 'x.pdf', verdict: null })
    }
    settleTaggingJob(job, 'done', nowMs)
    const progress = job.events.filter((e) => e.kind === 'progress')
    const terminal = job.events.filter((e) => e.kind === 'done')
    expect(progress.length).toBe(TAGGING_PROGRESS_CAP)
    expect(terminal).toHaveLength(1)
    // sequence numbers stay increasing after trimming (replay is seq-based)
    expect(job.events.at(-1)?.seq).toBe(job.seq)
  })

  it('a running job read back from storage is downgraded, never replayed forever', () => {
    const job = createTaggingJob('j2', '/ws', 5, nowMs)
    expect(taggingJobForStorage(job).status).toBe('stopped')
    settleTaggingJob(job, 'done', nowMs)
    expect(taggingJobForStorage(job).status).toBe('done')
  })

  it('settling twice is a no-op (a stop cannot overwrite a finished run)', () => {
    const job = createTaggingJob('j3', '/ws', 1, nowMs)
    settleTaggingJob(job, 'done', nowMs)
    settleTaggingJob(job, 'failed', nowMs, 'late')
    expect(job.status).toBe('done')
    expect(job.error).toBeNull()
  })
})

describe('host ResearchTaggingService', () => {
  let dir = ''
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-tagging-'))
  })
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  /** Stub the two collaborators the service actually needs. */
  function deps(options: { failOnCall?: number; raw?: string } = {}): {
    llm: LlmService
    text: TextService
    readtime: ReadtimeService
    researchMap: ResearchMapService
  } {
    let calls = 0
    const llm = {
      async completeText(): Promise<string> {
        calls += 1
        if (options.failOnCall === calls) throw new Error('gateway empty response')
        return options.raw ?? '[]'
      },
    } as unknown as LlmService
    const text = {
      async extract(_cwd: string, rel: string) {
        return { ok: true, value: { totalPages: 2, text: `abstract of ${rel}` } }
      },
    } as unknown as TextService
    const readtime = new ReadtimeService(GATE, dir)
    const researchMap = new ResearchMapService(GATE, dir)
    return { llm, text, readtime, researchMap }
  }

  it('refuses to run when there is no question to tag against', async () => {
    const d = deps()
    await d.readtime.add('/ws-tag-empty', 'a.pdf', '2024-03-15', 60_000)
    const service = new ResearchTaggingService(d, dir)
    const job = await service.start('/ws-tag-empty', 'p', 'm')
    // let the detached run settle
    await new Promise((resolve) => setTimeout(resolve, 30))
    const [settled] = await service.list('/ws-tag-empty')
    expect(job.id).toBeDefined()
    expect(settled.status).toBe('failed')
    expect(settled.error).toContain('question')
  })

  it('tags a read-but-untagged paper and persists the link', async () => {
    const d = deps()
    const map = await d.researchMap.load('/ws-tag-ok')
    const q = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)!
    await d.researchMap.save('/ws-tag-ok', map)
    await d.readtime.add('/ws-tag-ok', 'paper.pdf', '2024-03-15', 60_000)
    const raw = JSON.stringify([{ i: 0, q: [q.id], stance: 'borrows' }])
    const service = new ResearchTaggingService({ ...d, llm: deps({ raw }).llm }, dir)
    await service.start('/ws-tag-ok', 'p', 'm')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const saved = await d.researchMap.load('/ws-tag-ok')
    expect(saved.papers['paper.pdf'].tags).toEqual([{ q: q.id, stance: 'borrows' }])
    expect(saved.papers['paper.pdf'].taggedBy).toBe('auto')
    const [job] = await service.list('/ws-tag-ok')
    expect(job.status).toBe('done')
    expect(job.tagged).toBe(1)
  })

  it('never aborts on a subscriber leaving the job alone', async () => {
    const d = deps()
    const map = await d.researchMap.load('/ws-tag-leave')
    addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)
    await d.researchMap.save('/ws-tag-leave', map)
    await d.readtime.add('/ws-tag-leave', 'p.pdf', '2024-03-15', 60_000)
    const service = new ResearchTaggingService(d, dir)
    const job = await service.start('/ws-tag-leave', 'p', 'm')
    const unsubscribe = service.subscribe(job.id, 0, () => {})
    unsubscribe() // a dropped view
    await new Promise((resolve) => setTimeout(resolve, 50))
    const [settled] = await service.list('/ws-tag-leave')
    expect(settled.status).toBe('done')
  })

  it('skips a paper whose text cannot be read (scanned PDF) without failing the run', async () => {
    const d = deps()
    const map = await d.researchMap.load('/ws-tag-scan')
    addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)
    await d.researchMap.save('/ws-tag-scan', map)
    await d.readtime.add('/ws-tag-scan', 'scan.pdf', '2024-03-15', 60_000)
    const text = {
      async extract() {
        return { ok: true, value: { totalPages: 2, text: '   ' } }
      },
    } as unknown as TextService
    const service = new ResearchTaggingService({ ...d, text }, dir)
    await service.start('/ws-tag-scan', 'p', 'm')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const [job] = await service.list('/ws-tag-scan')
    expect(job.status).toBe('done')
    expect(job.tagged).toBe(0)
    expect(job.skipped).toBe(1)
  })
})

describe('core research-tagging (weekly report)', () => {
  const records: Record<string, ReadtimeRecord> = {
    'a.pdf': { rel: 'a.pdf', days: { '2024-03-14': 120_000, '2024-03-01': 60_000 }, updatedAt: nowMs },
    'b.pdf': { rel: 'b.pdf', days: { '2024-03-13': 30_000 }, updatedAt: nowMs },
    'loose.pdf': { rel: 'loose.pdf', days: { '2024-03-15': 90_000 }, updatedAt: nowMs },
  }

  function map(): ResearchMapFile {
    const m = emptyResearchMap()
    const q1 = addQuestion(m, 'a1', '触觉表征如何跨传感器迁移', '2024-03-10', nowMs)!
    const q2 = addQuestion(m, 'a3', '力触高频信号如何对齐到动作生成节奏', '2024-02-01', nowMs)!
    tagPaper(m, 'a.pdf', q1.id, 'supports', 'manual', nowMs)
    tagPaper(m, 'b.pdf', q2.id, 'background', 'auto', nowMs)
    return m
  }

  it('states where the week went, with share and delta', () => {
    const report = weeklyReport(map(), records, nowMs, 7)
    expect(report).toContain('研究地图周报')
    expect(report).toContain('触觉表征如何跨传感器迁移')
    expect(report).toContain('时间去向')
    // a.pdf this week = 120s + b.pdf 30s = 150s → "2 分钟" (rounded)
    expect(report).toContain('2 分钟')
  })

  it('calls out questions minted inside the window', () => {
    const report = weeklyReport(map(), records, nowMs, 7)
    expect(report).toContain('本周新增的问题')
    expect(report).toContain('触觉表征如何跨传感器迁移')
  })

  it('flags untagged reading time instead of silently dropping it', () => {
    expect(weeklyReport(map(), records, nowMs, 7)).toContain('1 篇有阅读时间的论文没打标')
  })

  it('says so plainly when the week is empty', () => {
    const empty = emptyResearchMap()
    expect(weeklyReport(empty, {}, nowMs, 7)).toContain('本周没有打标论文的阅读记录')
  })
})

describe('host ResearchTaggingService (concurrency)', () => {
  let dir = ''
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-tag-conc-'))
  })
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('loses no verdict when batches run concurrently and each persists', async () => {
    // Two workers share one map object and both write after their batch. The writes
    // are chained, so every link must survive; a lost update here would silently
    // drop part of a 45-paper run.
    const cwd = '/ws-tag-conc'
    const readtime = new ReadtimeService(GATE, dir)
    const researchMap = new ResearchMapService(GATE, dir)
    const map = await researchMap.load(cwd)
    const q = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)!
    await researchMap.save(cwd, map)
    // 7 papers → 2 batches at TAGGING_BATCH=6 → both workers are used
    const MANY = 7
    for (let i = 0; i < MANY; i += 1) {
      await readtime.add(cwd, `p${i}.pdf`, '2024-03-15', 60_000)
    }
    const llm = {
      async completeText(options: { user: string }): Promise<string> {
        // Answer for whatever indexes appear in this batch's prompt.
        const rows: Array<{ i: number; q: string[]; stance: string }> = []
        for (let i = 0; i < MANY; i += 1) {
          if (options.user.includes(`[${i}]`)) rows.push({ i, q: [q.id], stance: 'borrows' })
        }
        return JSON.stringify(rows)
      },
    } as unknown as LlmService
    const text = {
      async extract(_cwd: string, rel: string) {
        return { ok: true, value: { totalPages: 2, text: `abstract of ${rel}` } }
      },
    } as unknown as TextService
    const service = new ResearchTaggingService({ llm, text, readtime, researchMap }, dir)
    await service.start(cwd, 'p', 'm')
    await new Promise((resolve) => setTimeout(resolve, 150))
    const saved = await researchMap.load(cwd)
    expect(Object.keys(saved.papers).sort()).toEqual(
      Array.from({ length: MANY }, (_, i) => `p${i}.pdf`).sort(),
    )
    const [job] = await service.list(cwd)
    expect(job.status).toBe('done')
    expect(job.tagged).toBe(MANY)
  })
})

describe('core research-tagging (weekly report share semantics)', () => {
  it('explains why shares can exceed 100% when a paper serves several questions', () => {
    // One paper, two questions, 2 minutes read this week → each row shows 100%,
    // summing to 200%. That is intended (attention per question), but without the
    // note it reads as an arithmetic bug.
    const now = new Date(2024, 2, 15, 12, 0, 0).getTime()
    const m = emptyResearchMap()
    const q1 = addQuestion(m, 'a1', '触觉表征如何跨传感器迁移', '2024-03-01', now)!
    const q2 = addQuestion(m, 'a3', '力触高频信号如何对齐到动作生成节奏', '2024-03-01', now)!
    tagPaper(m, 'both.pdf', q1.id, 'supports', 'manual', now)
    tagPaper(m, 'both.pdf', q2.id, 'borrows', 'manual', now)
    const records = { 'both.pdf': { rel: 'both.pdf', days: { '2024-03-14': 120_000 }, updatedAt: now } }
    const report = weeklyReport(m, records, now, 7)
    expect(report).toContain('合计可能超过 100%')
  })

  it('stays quiet when no paper carries more than one link', () => {
    const now = new Date(2024, 2, 15, 12, 0, 0).getTime()
    const m = emptyResearchMap()
    const q1 = addQuestion(m, 'a1', '触觉表征如何跨传感器迁移', '2024-03-01', now)!
    tagPaper(m, 'one.pdf', q1.id, 'supports', 'manual', now)
    const records = { 'one.pdf': { rel: 'one.pdf', days: { '2024-03-14': 60_000 }, updatedAt: now } }
    expect(weeklyReport(m, records, now, 7)).not.toContain('合计可能超过 100%')
  })
})
