/**
 * Tests for the research map: the three-level model (anchors / questions /
 * stances), tagging mutation (tag / untag / merge), persistence round-trip,
 * and the aggregations that feed the trace views (per-question totals, the
 * weekly anchor timeline, the migration table, cooldown idle days).
 * @module dsh-reader/tests/research-map
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  addQuestion,
  aggregateQuestions,
  emptyResearchMap,
  isActionableQuestion,
  mergeQuestions,
  migrationTable,
  parseResearchMapFile,
  questionPapers,
  questionTimeline,
  tagPaper,
  untagPaper,
  SEED_ANCHORS,
  type ResearchMapFile,
} from '../src/core/research-map.ts'
import type { ReadtimeRecord } from '../src/core/readtime.ts'
import { ResearchMapService } from '../src/host/research-map.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

const nowMs = new Date(2024, 2, 15, 12, 0, 0).getTime() // local 2024-03-15 noon (Friday)

function record(rel: string, days: Record<string, number>): ReadtimeRecord {
  return { rel, days, updatedAt: nowMs }
}

/** A map with two questions under two anchors and three tagged papers. */
function fixtureMap(): ResearchMapFile {
  const map = emptyResearchMap()
  const q1 = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)
  const q2 = addQuestion(map, 'a3', '力触高频信号如何对齐到动作生成节奏', '2024-02-25', nowMs)
  if (q1 === null || q2 === null) throw new Error('fixture questions must be accepted')
  tagPaper(map, 'a.pdf', q1.id, 'supports', 'auto', nowMs)
  tagPaper(map, 'b.pdf', q1.id, 'background', 'auto', nowMs)
  tagPaper(map, 'b.pdf', q2.id, 'supports', 'auto', nowMs)
  tagPaper(map, 'c.pdf', q2.id, 'supports', 'manual', nowMs)
  return map
}

const RECORDS: Record<string, ReadtimeRecord> = {
  // a.pdf: 2h last week, 1h this week
  'a.pdf': record('a.pdf', { '2024-03-04': 120_000, '2024-03-12': 60_000 }),
  // b.pdf: read two months ago (idle), plus today
  'b.pdf': record('b.pdf', { '2024-01-10': 90_000, '2024-03-15': 30_000 }),
  // c.pdf: tagged manually, never read
  'c.pdf': record('c.pdf', {}),
  // d.pdf: read but untagged — must never appear anywhere
  'd.pdf': record('d.pdf', { '2024-03-15': 999_000 }),
}

describe('core research-map (three-level model)', () => {
  it('seeds the six fixed anchors', () => {
    const map = emptyResearchMap()
    expect(map.anchors).toHaveLength(6)
    expect(map.anchors.map((a) => a.id)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'a6'])
    expect(map.questions).toHaveLength(0)
  })

  it('rejects bare domain names as questions', () => {
    expect(isActionableQuestion('触觉')).toBe(false)
    expect(isActionableQuestion('世界模型')).toBe(false)
    expect(isActionableQuestion('灵巧操作')).toBe(false)
    expect(isActionableQuestion('触觉表征如何跨传感器迁移')).toBe(true)
    expect(isActionableQuestion('世界模型能否替代真实交互做预训练')).toBe(true)
    expect(isActionableQuestion('接触丰富操作的 sim-to-real 差距来源')).toBe(true)
  })

  it('rejects questions under unknown anchors', () => {
    const map = emptyResearchMap()
    expect(addQuestion(map, 'a99', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)).toBeNull()
  })

  it('dedupes questions by exact text', () => {
    const map = emptyResearchMap()
    const first = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)
    const second = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-21', nowMs)
    expect(first).not.toBeNull()
    expect(second?.id).toBe(first?.id)
    expect(map.questions).toHaveLength(1)
  })

  it('mints unique question ids', () => {
    const map = emptyResearchMap()
    const ids = new Set<string>()
    for (let i = 0; i < 20; i += 1) {
      const q = addQuestion(map, 'a1', `触觉表征如何跨传感器迁移 变体${i}号`, '2024-02-20', nowMs)
      expect(q).not.toBeNull()
      expect(ids.has(q!.id)).toBe(false)
      ids.add(q!.id)
    }
  })

  it('re-links a paper with an updated stance instead of duplicating', () => {
    const map = emptyResearchMap()
    const q = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)!
    tagPaper(map, 'a.pdf', q.id, 'background', 'auto', nowMs)
    tagPaper(map, 'a.pdf', q.id, 'supports', 'auto', nowMs)
    expect(map.papers['a.pdf'].tags).toHaveLength(1)
    expect(map.papers['a.pdf'].tags[0].stance).toBe('supports')
  })

  it('manual tagging is sticky: auto re-tag does not demote taggedBy', () => {
    const map = emptyResearchMap()
    const q = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)!
    tagPaper(map, 'a.pdf', q.id, 'supports', 'manual', nowMs)
    tagPaper(map, 'a.pdf', q.id, 'borrows', 'auto', nowMs)
    expect(map.papers['a.pdf'].taggedBy).toBe('manual')
    expect(map.papers['a.pdf'].tags[0].stance).toBe('borrows')
  })

  it('untag removes the link and drops empty paper records', () => {
    const map = fixtureMap()
    const q1 = map.questions[0]
    untagPaper(map, 'a.pdf', q1.id)
    expect(map.papers['a.pdf']).toBeUndefined()
    expect(Object.keys(map.papers)).toContain('b.pdf')
  })

  it('merge relinks every paper and keeps the wider activity window', () => {
    const map = emptyResearchMap()
    const q1 = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)!
    const q2 = addQuestion(map, 'a1', '触觉表征能否跨本体复用', '2024-03-01', nowMs)!
    tagPaper(map, 'a.pdf', q1.id, 'supports', 'auto', nowMs)
    tagPaper(map, 'b.pdf', q1.id, 'background', 'auto', nowMs)
    tagPaper(map, 'b.pdf', q2.id, 'borrows', 'auto', nowMs) // collision: q2 stance wins
    expect(mergeQuestions(map, q1.id, q2.id)).toBe(true)
    expect(map.questions).toHaveLength(1)
    expect(map.papers['a.pdf'].tags).toEqual([{ q: q2.id, stance: 'supports' }])
    expect(map.papers['b.pdf'].tags).toEqual([{ q: q2.id, stance: 'borrows' }])
    expect(map.questions[0].createdAt).toBe('2024-02-20')
  })

  it('merge refuses self-merge and unknown ids', () => {
    const map = fixtureMap()
    const [q1, q2] = map.questions
    expect(mergeQuestions(map, q1.id, q1.id)).toBe(false)
    expect(mergeQuestions(map, q1.id, 'q-none')).toBe(false)
  })
})

describe('core research-map (aggregation joins)', () => {
  it('aggregateQuestions sums linked papers and computes idle days', () => {
    const map = fixtureMap()
    const rows = aggregateQuestions(map, RECORDS, nowMs)
    const [q1, q2] = map.questions
    const row1 = rows.find((r) => r.questionId === q1.id)!
    const row2 = rows.find((r) => r.questionId === q2.id)!
    // q1: a.pdf(120k+60k) + b.pdf(90k+30k) = 300k
    expect(row1.totalMs).toBe(300_000)
    expect(row1.paperCount).toBe(2)
    expect(row1.supportsCount).toBe(1)
    expect(row1.lastActiveDay).toBe('2024-03-15')
    expect(row1.idleDays).toBe(0)
    // q2: b.pdf(120k) + c.pdf(0) — c.pdf tagged but never read still counts as a paper
    expect(row2.totalMs).toBe(120_000)
    expect(row2.paperCount).toBe(2)
    // untagged d.pdf never leaks in
    expect(rows.every((r) => r.totalMs < 999_000)).toBe(true)
  })

  it('aggregateQuestions marks never-read questions idle=Infinity', () => {
    const map = emptyResearchMap()
    const q = addQuestion(map, 'a1', '触觉表征如何跨传感器迁移', '2024-02-20', nowMs)!
    tagPaper(map, 'c.pdf', q.id, 'supports', 'auto', nowMs) // c.pdf has no readtime
    const rows = aggregateQuestions(map, RECORDS, nowMs)
    expect(rows[0].idleDays).toBe(Infinity)
    expect(rows[0].totalMs).toBe(0)
  })

  it('questionTimeline buckets weekly and multi-anchor papers count in each row', () => {
    const map = fixtureMap()
    const timeline = questionTimeline(map, RECORDS, nowMs, 4)
    expect(timeline.labels).toHaveLength(4)
    // weeks of 2024-02-26, 03-04, 03-11 (this week starts Mon 03-11)
    expect(timeline.labels[3]).toBe('03-11')
    const a1 = timeline.rows.find((r) => r.anchor.id === 'a1')!
    const a3 = timeline.rows.find((r) => r.anchor.id === 'a3')!
    // a.pdf under a1: 120k in 03-04 week, 60k in 03-11 week
    // b.pdf under a1 AND a3: 30k today (03-15, the 03-11 week)
    expect(a1.buckets).toEqual([0, 0, 120_000, 90_000])
    expect(a3.buckets).toEqual([0, 0, 0, 30_000])
    expect(a1.totalMs).toBe(210_000)
    expect(a3.totalMs).toBe(30_000)
  })

  it('migrationTable compares last 30d vs the previous 30d per anchor', () => {
    const map = fixtureMap()
    const rows = migrationTable(map, RECORDS, nowMs, 30)
    const a1 = rows.find((r) => r.anchor.id === 'a1')!
    // recent window 2024-02-14..03-15: a.pdf 120k+60k, b.pdf 30k = 210k
    // previous window 2024-01-15..02-13: nothing
    expect(a1.recentMs).toBe(210_000)
    expect(a1.previousMs).toBe(0)
    expect(a1.deltaMs).toBe(210_000)
    // untagged d.pdf (999k today) must not move any anchor
    expect(rows.reduce((sum, r) => sum + r.recentMs, 0)).toBe(240_000)
  })

  it('questionPapers lists linked papers most-read first', () => {
    const map = fixtureMap()
    const [q1] = map.questions
    const papers = questionPapers(map, RECORDS, q1.id)
    expect(papers.map((p) => p.rel)).toEqual(['a.pdf', 'b.pdf'])
    expect(papers[0].totalMs).toBe(180_000)
    expect(papers[0].stance).toBe('supports')
  })

  it('question creation day is never rewritten by later reading data', () => {
    // The bug this guards: deriving "when did this question appear" from readtime
    // made an old paper tagged today look like a brand-new question in the weekly
    // report. `createdAt` answers "when did I write this question" instead.
    const map = fixtureMap()
    const [q1] = map.questions
    expect(q1.createdAt).toBe('2024-02-20')
    // b.pdf (linked to q1) was read back on 2024-01-10, BEFORE the question existed.
    // Aggregates may report that reading day, but createdAt must not move.
    const rows = aggregateQuestions(map, RECORDS, nowMs)
    expect(rows.find((r) => r.questionId === q1.id)!.lastActiveDay).toBe('2024-03-15')
    expect(q1.createdAt).toBe('2024-02-20')
  })
})

describe('core research-map (persistence round-trip)', () => {
  it('parse accepts its own serialization', () => {
    const map = fixtureMap()
    const parsed = parseResearchMapFile(JSON.parse(JSON.stringify(map)))
    expect(parsed).not.toBeNull()
    expect(parsed!.anchors).toEqual(map.anchors)
    expect(parsed!.questions).toEqual(map.questions)
    expect(parsed!.papers).toEqual(map.papers)
  })

  it('parse drops links to unknown questions and unknown stances', () => {
    const map = fixtureMap()
    const raw = JSON.parse(JSON.stringify(map))
    raw.papers['x.pdf'] = { rel: 'x.pdf', tags: [{ q: 'q-ghost', stance: 'supports' }, { q: map.questions[0].id, stance: 'nonsense' }], taggedBy: 'auto', taggedAt: 1 }
    const parsed = parseResearchMapFile(raw)!
    expect(parsed.papers['x.pdf'].tags).toEqual([{ q: map.questions[0].id, stance: 'background' }])
  })

  it('parse rejects garbage without throwing', () => {
    expect(parseResearchMapFile(null)).toBeNull()
    expect(parseResearchMapFile('x')).toBeNull()
    expect(parseResearchMapFile({ anchors: 'nope' })).toBeNull()
  })
})

describe('host ResearchMapService', () => {
  let dir = ''
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-research-map-'))
  })
  afterAll(async () => {
    if (dir !== '') await fs.rm(dir, { recursive: true, force: true })
  })

  const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

  it('load seeds the fixed anchors on first read', async () => {
    const service = new ResearchMapService(gate, dir)
    const map = await service.load('/ws')
    expect(map.anchors).toHaveLength(SEED_ANCHORS.length)
    expect(map.questions).toHaveLength(0)
  })

  it('persists tags across service instances (per-workspace file)', async () => {
    const first = new ResearchMapService(gate, dir)
    const added = await first.addQuestion('/ws', 'a1', '触觉表征如何跨传感器迁移', '2024-02-20')
    expect(added).not.toBeNull()
    await first.tag('/ws', 'a.pdf', added!.question.id, 'supports', 'manual')
    const second = new ResearchMapService(gate, dir)
    const loaded = await second.load('/ws')
    expect(loaded.papers['a.pdf'].tags[0].stance).toBe('supports')
    expect(loaded.papers['a.pdf'].taggedBy).toBe('manual')
    expect(loaded.questions[0].text).toBe('触觉表征如何跨传感器迁移')
  })

  it('rejects tagging unknown questions and keeps the file untouched', async () => {
    const service = new ResearchMapService(gate, dir)
    const result = await service.tag('/ws', 'a.pdf', 'q-ghost', 'supports', 'auto')
    expect(result).toBeNull()
    const loaded = await service.load('/ws')
    expect(Object.keys(loaded.papers)).toHaveLength(1) // only the previous test's a.pdf
  })

  it('save failure never throws (best-effort like readtime)', async () => {
    const brokenDir = path.join(dir, 'definitely-not-creatable\0')
    const service = new ResearchMapService(gate, brokenDir)
    await expect(service.save('/ws', emptyResearchMap())).resolves.toBeUndefined()
  })
})

describe('core research-map (legacy file upgrade)', () => {
  it('carries `firstSeen` forward as createdAt instead of blanking history', () => {
    // Files written before the createdAt rename exist in the wild (including the
    // user's own seeded map); dropping the day would make every old question look
    // brand new in the weekly report.
    const legacy = {
      version: 1,
      anchors: [{ id: 'a1', label: '触觉/力觉表征学习' }],
      questions: [{ id: 'q-old', anchor: 'a1', text: '触觉表征如何跨传感器迁移', firstSeen: '2026-08-25', lastActive: '2026-09-01' }],
      papers: {},
    }
    const parsed = parseResearchMapFile(legacy)!
    expect(parsed.questions[0].createdAt).toBe('2026-08-25')
  })

  it('prefers createdAt when both fields are present', () => {
    const both = {
      version: 1,
      anchors: [{ id: 'a1', label: 'A' }],
      questions: [{ id: 'q', anchor: 'a1', text: '触觉表征如何跨传感器迁移', createdAt: '2026-10-01', firstSeen: '2026-08-25' }],
      papers: {},
    }
    expect(parseResearchMapFile(both)!.questions[0].createdAt).toBe('2026-10-01')
  })
})

describe('core research-map (actionable question gate)', () => {
  it('accepts legitimate questions that carry no question word', () => {
    // Regression: a vocabulary-only gate used to refuse these, and a refused
    // question silently disappears from the map.
    expect(isActionableQuestion('GelSight 的标定误差有多大')).toBe(true)
    expect(isActionableQuestion('触觉数据稀缺下的自监督方案')).toBe(true)
    expect(isActionableQuestion('接触丰富操作的 sim-to-real 差距来源')).toBe(true)
    expect(isActionableQuestion('力触高频信号如何对齐到动作生成节奏')).toBe(true)
  })

  it('still refuses bare domain names — the whole point of the question layer', () => {
    for (const bare of ['触觉', '世界模型', '灵巧操作', 'VLA', '触觉感知']) {
      expect(isActionableQuestion(bare)).toBe(false)
    }
  })
})

describe('core research-map (timeline labels across a year boundary)', () => {
  it('keeps the year on ticks from another calendar year', () => {
    // 12 weeks back from mid-January reaches into the previous year; two "01-05"
    // ticks would otherwise be indistinguishable on the axis.
    const map = fixtureMap()
    const jan = new Date(2027, 0, 15, 12, 0, 0).getTime()
    const timeline = questionTimeline(map, RECORDS, jan, 12)
    const years = new Set(timeline.labels.filter((l) => l.includes('-')).map((l) => l.slice(0, 4)))
    // at least one long-form (YYYY-MM-DD) label exists for the straddled year
    expect(timeline.labels.some((label) => label.length === 10)).toBe(true)
    // the newest tick stays short (same year as "now")
    expect(timeline.labels.at(-1)!.length).toBe(5)
    expect(years.size).toBeGreaterThanOrEqual(1)
  })
})
