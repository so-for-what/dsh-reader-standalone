/**
 * Research map (领域追溯): the "what did I spend reading time ON" layer.
 *
 * Three-level structure, deliberately NOT a flat tag vocabulary:
 * - **Anchors** (固定 6 个): the stable pillars of the user's research program
 *   (触觉表征 / 触觉世界模型 / VLA 时序对齐 / 接触丰富操作与数据 / 触觉传感
 *   与采集 / 跨模态融合). Anchors never churn, so year-over-year comparisons
 *   stay aligned.
 * - **Questions** (AI 生长): predicate-bearing question strings hung under an
 *   anchor, e.g. "力触高频信号如何对齐到动作生成节奏". A question is valid
 *   only if it implies a next action ("该读什么 / 该补什么") — bare domain
 *   names ("世界模型") are rejected by design.
 * - **Stances**: each paper→question link carries supports / borrows /
 *   background (challenges is manual-only). Time becomes an argument trail.
 *
 * The atomic fact stays the readtime file's per-document per-day milliseconds;
 * this map is only a derivable rel→questions mapping joined at query time.
 * Relabeling / merging / re-tagging never touches historical time data.
 *
 * All functions here are pure — host/client only persist or render.
 * @module dsh-reader/core/research-map
 */

import type { ReadtimeRecord } from './readtime.ts'
import { dayKey } from './readtime.ts'

/** A paper's stance toward a question. challenges is set manually only. */
export type ResearchStance = 'supports' | 'borrows' | 'background' | 'challenges'

/** Who produced a paper's tags. */
export type TagSource = 'auto' | 'manual'

/** One fixed pillar of the research program. */
export interface ResearchAnchor {
  id: string
  label: string
}

/** One research question hung under an anchor. */
export interface ResearchQuestion {
  id: string
  /** Owning anchor id. */
  anchor: string
  /** Predicate-bearing question sentence (not a bare domain name). */
  text: string
  /**
   * The day this question was created ('YYYY-MM-DD').
   *
   * Deliberately NEVER recomputed from reading data: it answers "when did this
   * question enter my research map", which is what the weekly report's "new
   * questions this week" section needs. Deriving it from readtime would silently
   * rewrite history the first time an old paper gets tagged.
   */
  createdAt: string
}

/** One paper→question link. */
export interface PaperTag {
  /** Question id. */
  q: string
  stance: ResearchStance
}

/** Per-paper tagging record. */
export interface PaperResearchTags {
  rel: string
  tags: PaperTag[]
  taggedBy: TagSource
  taggedAt: number
}

/** The persisted per-workspace research-map file. */
export interface ResearchMapFile {
  version: 1
  anchors: ResearchAnchor[]
  questions: ResearchQuestion[]
  /** rel → tags. */
  papers: Record<string, PaperResearchTags>
}

/** The six seed anchors (user-adjustable later from the panel). */
export const SEED_ANCHORS: ResearchAnchor[] = [
  { id: 'a1', label: '触觉/力觉表征学习' },
  { id: 'a2', label: '触觉世界模型与预测' },
  { id: 'a3', label: '动作生成与 VLA 时序对齐' },
  { id: 'a4', label: '接触丰富操作与数据' },
  { id: 'a5', label: '触觉传感器与采集' },
  { id: 'a6', label: '跨模态融合' },
]

/** Create an empty map pre-seeded with the fixed anchors. */
export function emptyResearchMap(): ResearchMapFile {
  return { version: 1, anchors: SEED_ANCHORS.map((a) => ({ ...a })), questions: [], papers: {} }
}

const QUESTION_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

/** Mint a short unique question id not already used in the map. */
export function mintQuestionId(map: ResearchMapFile): string {
  let id = ''
  do {
    id = 'q-'
    for (let i = 0; i < 6; i += 1) {
      id += QUESTION_ID_ALPHABET[Math.floor(Math.random() * QUESTION_ID_ALPHABET.length)]
    }
  } while (map.questions.some((q) => q.id === id))
  return id
}

/** Validate a question sentence: must imply an action, not be a bare noun. */
/**
 * Does this read as an actionable research question rather than a bare domain
 * name?
 *
 * The whole point of the question layer is that each entry implies a next action
 * ("该读什么 / 该补什么"), so "灵巧操作" must be refused while "GelSight 的标定误差
 * 有多大" must pass. Two independent accept paths, because a single hard-coded
 * vocabulary is brittle in both directions:
 *
 * 1. **Interrogative or relational structure** — a question word (如何 / 能否 /
 *    多少 / 多大 / 哪些 …), a comparison ("A 与 B 的关系"), or a causal/qualifying
 *    frame (差距来源 / 如何对齐 / 是否替代).
 * 2. **Predicate-bearing clause** — long enough AND contains a verb-ish marker,
 *    so a descriptive phrase like "触觉数据稀缺下的自监督方案" still counts even
 *    without a question word.
 *
 * Refusing a legitimate question is worse than accepting a sloppy one: the UI
 * tells the user why, and they can rephrase — but a silently rejected good idea
 * just disappears.
 */
export function isActionableQuestion(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length < 6) return false
  // Path 1: interrogative / relational structure.
  const interrogative = /[如可怎什为何谁哪]|多少|多大|多长|多久|几种|是否|能否|会不会|要不要|有没有|值不值|的关系|之[间外内]|相比|对比/.test(trimmed)
  if (interrogative) return true
  // Path 2: a clause with a predicate, not a bare noun stack. Chinese has no
  // spaces, so length plus a connect/verb marker is the practical signal.
  const predicate = /[与和或及]|之下|上|里|中|时|后|前|使得|导致|影响|决定|约束|限制|优化|提升|降低|增强|构建|训练|标注|采集|评估|测量|计算|预测|生成|控制|迁移|对齐|融合|拆分|对比|替代|缺乏|稀缺|不足|误差|差距|来源|方案|框架|流程|指标|基线|数据|表征|模型|方法/.test(trimmed)
  return trimmed.length >= 10 && predicate
}

/**
 * Add (or find by exact text) a question under an anchor. Idempotent by text:
 * re-adding the same sentence returns the existing question.
 */
export function addQuestion(
  map: ResearchMapFile,
  anchor: string,
  text: string,
  day: string,
  nowMs: number,
): ResearchQuestion | null {
  const trimmed = text.trim()
  if (!isActionableQuestion(trimmed)) return null
  if (!map.anchors.some((a) => a.id === anchor)) return null
  const existing = map.questions.find((q) => q.text === trimmed)
  if (existing !== undefined) return existing
  const question: ResearchQuestion = {
    id: mintQuestionId(map),
    anchor,
    text: trimmed,
    createdAt: day,
  }
  map.questions.push(question)
  return question
}

/** Link one paper to one question; re-linking updates the stance. */
export function tagPaper(
  map: ResearchMapFile,
  rel: string,
  questionId: string,
  stance: ResearchStance,
  source: TagSource,
  nowMs: number,
): PaperResearchTags | null {
  if (rel === '') return null
  if (!map.questions.some((q) => q.id === questionId)) return null
  const existing = map.papers[rel]
  const tags = existing !== undefined ? [...existing.tags] : []
  const index = tags.findIndex((tag) => tag.q === questionId)
  if (index >= 0) tags[index] = { q: questionId, stance }
  else tags.push({ q: questionId, stance })
  const record: PaperResearchTags = {
    rel,
    tags,
    taggedBy: existing?.taggedBy === 'manual' ? 'manual' : source,
    taggedAt: nowMs,
  }
  map.papers[rel] = record
  return record
}

/** Remove one paper→question link. */
export function untagPaper(map: ResearchMapFile, rel: string, questionId: string): void {
  const record = map.papers[rel]
  if (record === undefined) return
  record.tags = record.tags.filter((tag) => tag.q !== questionId)
  if (record.tags.length === 0) delete map.papers[rel]
}

/**
 * Merge question `fromId` into `toId`: every paper linked to from is relinked
 * to to (stance of to wins on collision), then from is removed.
 */
export function mergeQuestions(map: ResearchMapFile, fromId: string, toId: string): boolean {
  if (fromId === toId) return false
  const from = map.questions.find((q) => q.id === fromId)
  const to = map.questions.find((q) => q.id === toId)
  if (from === undefined || to === undefined) return false
  for (const record of Object.values(map.papers)) {
    const fromIndex = record.tags.findIndex((tag) => tag.q === fromId)
    if (fromIndex < 0) continue
    const toIndex = record.tags.findIndex((tag) => tag.q === toId)
    if (toIndex >= 0) record.tags.splice(fromIndex, 1)
    else record.tags[fromIndex] = { q: toId, stance: record.tags[fromIndex].stance }
  }
  // Keep the earlier creation day: the merged question entered the map when its
  // oldest half did.
  to.createdAt = from.createdAt < to.createdAt ? from.createdAt : to.createdAt
  map.questions = map.questions.filter((q) => q.id !== fromId)
  return true
}

/* ------------------------------------------------------------------ */
/* Aggregation: join the map with readtime into per-question series.   */
/* ------------------------------------------------------------------ */

/** One question's aggregated footprint over the readtime data. */
export interface QuestionAggregate {
  questionId: string
  anchorId: string
  text: string
  totalMs: number
  paperCount: number
  supportsCount: number
  /** Last calendar day any linked paper had reading time ('' if none). */
  lastActiveDay: string
  /** Days since lastActiveDay (Infinity when never read). */
  idleDays: number
}

/** One anchor row of the timeline: per-week ms plus its questions. */
export interface AnchorTimelineRow {
  anchor: ResearchAnchor
  /** Per-bucket ms, aligned with the labels array. */
  buckets: number[]
  totalMs: number
}

/** The timeline: week bucket labels + one row per anchor. */
export interface QuestionTimeline {
  /** Week-start day labels ('MM-DD'), oldest first. */
  labels: string[]
  rows: AnchorTimelineRow[]
}

const DAY_MS = 86_400_000
/** A question counts as active if read within this window. */
export const QUESTION_IDLE_DAYS = 21

/**
 * Is this rel a live library document?
 *
 * `.trash/` entries keep their readtime history (deliberately — restoring a file
 * should restore its hours), but they must never appear in the research map: a
 * deleted paper is not something you are still working on, and offering it to the
 * AI tagger would burn quota on a file the user threw away.
 */
export function isLiveDocument(rel: string): boolean {
  return rel !== '' && !rel.startsWith('.trash/') && rel !== '.trash'
}

/** The rels the research map should consider: live docs with reading time. */
export function readDocumentRels(records: Readonly<Record<string, ReadtimeRecord>>): string[] {
  return Object.keys(records).filter((rel) => {
    if (!isLiveDocument(rel)) return false
    const record = records[rel]
    return record !== undefined && Object.values(record.days).some((ms) => ms > 0)
  })
}

/**
 * Aggregate every question over the readtime records. A paper linked to
 * several questions contributes its full time to each (the questions are not
 * zero-sum: one paper can serve several arguments).
 */
export function aggregateQuestions(
  map: ResearchMapFile,
  records: Readonly<Record<string, ReadtimeRecord>>,
  nowMs: number,
): QuestionAggregate[] {
  const todayKey = dayKey(nowMs)
  const out: QuestionAggregate[] = []
  for (const question of map.questions) {
    let totalMs = 0
    let paperCount = 0
    let supportsCount = 0
    let lastActiveDay = ''
    for (const [rel, paper] of Object.entries(map.papers)) {
      const link = paper.tags.find((tag) => tag.q === question.id)
      if (link === undefined) continue
      if (!isLiveDocument(rel)) continue
      paperCount += 1
      if (link.stance === 'supports') supportsCount += 1
      const record = records[rel]
      if (record === undefined) continue
      for (const [day, ms] of Object.entries(record.days)) {
        totalMs += ms
        if (day > lastActiveDay) lastActiveDay = day
      }
    }
    const idleDays = lastActiveDay === ''
      ? Infinity
      : Math.floor((new Date(todayKey).getTime() - new Date(lastActiveDay).getTime()) / DAY_MS)
    out.push({
      questionId: question.id,
      anchorId: question.anchor,
      text: question.text,
      totalMs,
      paperCount,
      supportsCount,
      lastActiveDay,
      idleDays,
    })
  }
  return out.sort((a, b) => b.totalMs - a.totalMs)
}

/**
 * Build the per-anchor weekly timeline over the last `weeks` weeks. Paper time
 * is attributed to an anchor through each of its question links (a paper under
 * two anchors counts in both rows — the timeline answers "how much attention
 * did each pillar get", not a zero-sum budget).
 */
export function questionTimeline(
  map: ResearchMapFile,
  records: Readonly<Record<string, ReadtimeRecord>>,
  nowMs: number,
  weeks = 12,
): QuestionTimeline {
  // Anchor lookup for question → anchor.
  const anchorOf = new Map<string, string>()
  for (const question of map.questions) anchorOf.set(question.id, question.anchor)

  // rel → set of anchor ids this paper touches.
  const anchorsOfRel = new Map<string, Set<string>>()
  for (const [rel, paper] of Object.entries(map.papers)) {
    const set = new Set<string>()
    for (const tag of paper.tags) {
      const anchor = anchorOf.get(tag.q)
      if (anchor !== undefined) set.add(anchor)
    }
    if (set.size > 0 && isLiveDocument(rel)) anchorsOfRel.set(rel, set)
  }

  // Week buckets: [startDayKey, endDayKey) string-compared on 'YYYY-MM-DD'.
  const today = new Date(nowMs)
  today.setHours(0, 0, 0, 0)
  const day = today.getDay()
  const mondayOffset = (day + 6) % 7
  const thisMonday = new Date(today)
  thisMonday.setDate(today.getDate() - mondayOffset)
  const starts: string[] = []
  for (let w = weeks - 1; w >= 0; w -= 1) {
    const monday = new Date(thisMonday)
    monday.setDate(thisMonday.getDate() - w * 7)
    starts.push(dayKey(monday.getTime()))
  }
  // Labels drop the year inside one calendar year, but a 12-week window can
  // straddle New Year (e.g. 2026-11 → 2027-02), where two "01-05" ticks would be
  // indistinguishable. Add the year back for any tick whose year differs from the
  // newest tick.
  const newestYear = starts[starts.length - 1]?.slice(0, 4) ?? ''
  const labels = starts.map((key) => (key.slice(0, 4) === newestYear ? key.slice(5) : key))

  const rows: AnchorTimelineRow[] = map.anchors.map((anchor) => ({
    anchor,
    buckets: new Array<number>(weeks).fill(0),
    totalMs: 0,
  }))
  const rowOf = new Map<string, AnchorTimelineRow>()
  for (const row of rows) rowOf.set(row.anchor.id, row)

  for (const [rel, anchors] of anchorsOfRel) {
    const record = records[rel]
    if (record === undefined) continue
    for (const [day, ms] of Object.entries(record.days)) {
      let bucket = -1
      for (let i = 0; i < starts.length; i += 1) {
        if (day >= starts[i]) bucket = i
        else break
      }
      if (bucket < 0) continue
      for (const anchorId of anchors) {
        const row = rowOf.get(anchorId)
        if (row === undefined) continue
        row.buckets[bucket] += ms
        row.totalMs += ms
      }
    }
  }
  return { labels, rows }
}

/** One anchor's month-over-month shift. */
export interface MigrationRow {
  anchor: ResearchAnchor
  recentMs: number
  previousMs: number
  deltaMs: number
}

/**
 * Month-over-month attention shift per anchor: last `days` vs the `days`
 * before that. The answer to "最近冷落了哪个方向".
 */
export function migrationTable(
  map: ResearchMapFile,
  records: Readonly<Record<string, ReadtimeRecord>>,
  nowMs: number,
  days = 30,
): MigrationRow[] {
  const todayKey = dayKey(nowMs)
  const fromRecent = dayKey(nowMs - days * DAY_MS)
  const fromPrevious = dayKey(nowMs - 2 * days * DAY_MS)

  const anchorOf = new Map<string, string>()
  for (const question of map.questions) anchorOf.set(question.id, question.anchor)
  const anchorsOfRel = new Map<string, Set<string>>()
  for (const [rel, paper] of Object.entries(map.papers)) {
    const set = new Set<string>()
    for (const tag of paper.tags) {
      const anchor = anchorOf.get(tag.q)
      if (anchor !== undefined) set.add(anchor)
    }
    if (set.size > 0 && isLiveDocument(rel)) anchorsOfRel.set(rel, set)
  }

  const recent = new Map<string, number>()
  const previous = new Map<string, number>()
  for (const [rel, anchors] of anchorsOfRel) {
    const record = records[rel]
    if (record === undefined) continue
    for (const [day, ms] of Object.entries(record.days)) {
      let target: Map<string, number> | null = null
      if (day >= fromRecent && day <= todayKey) target = recent
      else if (day >= fromPrevious && day < fromRecent) target = previous
      if (target === null) continue
      for (const anchorId of anchors) target.set(anchorId, (target.get(anchorId) ?? 0) + ms)
    }
  }

  return map.anchors
    .map((anchor) => {
      const recentMs = recent.get(anchor.id) ?? 0
      const previousMs = previous.get(anchor.id) ?? 0
      return { anchor, recentMs, previousMs, deltaMs: recentMs - previousMs }
    })
    .sort((a, b) => Math.abs(b.deltaMs) - Math.abs(a.deltaMs))
}

/** Papers linked to one question, most-read first. */
export function questionPapers(
  map: ResearchMapFile,
  records: Readonly<Record<string, ReadtimeRecord>>,
  questionId: string,
): Array<{ rel: string; stance: ResearchStance; totalMs: number }> {
  const out: Array<{ rel: string; stance: ResearchStance; totalMs: number }> = []
  for (const [rel, paper] of Object.entries(map.papers)) {
    const link = paper.tags.find((tag) => tag.q === questionId)
    if (link === undefined) continue
    if (!isLiveDocument(rel)) continue
    let totalMs = 0
    const record = records[rel]
    if (record !== undefined) {
      for (const ms of Object.values(record.days)) totalMs += ms
    }
    out.push({ rel, stance: link.stance, totalMs })
  }
  return out.sort((a, b) => b.totalMs - a.totalMs)
}

/** Parse a persisted map file; returns null when the shape is unrecoverable. */
export function parseResearchMapFile(raw: unknown): ResearchMapFile | null {
  if (typeof raw !== 'object' || raw === null) return null
  const candidate = raw as Partial<ResearchMapFile>
  if (!Array.isArray(candidate.anchors) || !Array.isArray(candidate.questions)) return null
  if (typeof candidate.papers !== 'object' || candidate.papers === null) return null
  const map: ResearchMapFile = {
    version: 1,
    anchors: [],
    questions: [],
    papers: {},
  }
  for (const anchor of candidate.anchors) {
    if (typeof anchor !== 'object' || anchor === null) continue
    const a = anchor as Partial<ResearchAnchor>
    if (typeof a.id === 'string' && a.id !== '' && typeof a.label === 'string' && a.label !== '') {
      map.anchors.push({ id: a.id, label: a.label })
    }
  }
  const anchorIds = new Set(map.anchors.map((a) => a.id))
  for (const question of candidate.questions) {
    if (typeof question !== 'object' || question === null) continue
    // Files written before `createdAt` existed carry `firstSeen` instead. That
    // field was ALSO rewritten from reading data, so it is a lower bound rather
    // than a clean creation day — using it keeps the map's history instead of
    // blanking it, and any later edit overwrites it with a truthful value.
    const legacy = question as Partial<ResearchQuestion> & { firstSeen?: unknown }
    const q = question as Partial<ResearchQuestion>
    if (typeof q.id !== 'string' || q.id === '') continue
    if (typeof q.anchor !== 'string' || !anchorIds.has(q.anchor)) continue
    if (typeof q.text !== 'string' || q.text.trim() === '') continue
    const createdAt = typeof q.createdAt === 'string' && q.createdAt !== ''
      ? q.createdAt
      : typeof legacy.firstSeen === 'string' ? legacy.firstSeen : ''
    map.questions.push({
      id: q.id,
      anchor: q.anchor,
      text: q.text,
      createdAt,
    })
  }
  const questionIds = new Set(map.questions.map((q) => q.id))
  for (const [rel, paper] of Object.entries(candidate.papers)) {
    if (typeof paper !== 'object' || paper === null) continue
    const p = paper as Partial<PaperResearchTags>
    if (!Array.isArray(p.tags)) continue
    const tags: PaperTag[] = []
    for (const tag of p.tags) {
      if (typeof tag !== 'object' || tag === null) continue
      const t = tag as Partial<PaperTag>
      if (typeof t.q !== 'string' || !questionIds.has(t.q)) continue
      const stance: ResearchStance = t.stance === 'supports' || t.stance === 'borrows'
        || t.stance === 'background' || t.stance === 'challenges' ? t.stance : 'background'
      tags.push({ q: t.q, stance })
    }
    if (tags.length === 0) continue
    map.papers[rel] = {
      rel,
      tags,
      taggedBy: p.taggedBy === 'manual' ? 'manual' : 'auto',
      taggedAt: typeof p.taggedAt === 'number' ? p.taggedAt : 0,
    }
  }
  return map
}
