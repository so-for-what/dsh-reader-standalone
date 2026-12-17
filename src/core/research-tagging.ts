/**
 * AI tagging for the research map: turn a paper's title+abstract into links to
 * EXISTING research questions, plus the weekly report writer.
 *
 * Deliberate design limits (see AGENTS.md):
 * - **The model may not mint new questions.** It picks among the ones the human
 *   already wrote. The question layer IS the user's research judgment; letting a
 *   model append near-duplicates there would rot the map within weeks. If
 *   nothing fits, the honest answer is "none" — the paper stays untagged and
 *   shows up in the panel's worklist.
 * - **Stance is a hint, not a verdict.** A model reading a title+abstract can
 *   guess that a paper is background material, but "supports my argument" is the
 *   reader's own claim. Auto tags therefore land as `borrows` / `background`
 *   only; `supports` and `challenges` are manual. The panel shows who tagged
 *   what so a human can promote or override.
 *
 * All functions here are pure — the host service only runs the model and
 * persists, the client only renders.
 * @module dsh-reader/core/research-tagging
 */

import type { ResearchMapFile, ResearchStance } from './research-map.ts'
import { aggregateQuestions, isLiveDocument, migrationTable, QUESTION_IDLE_DAYS, readDocumentRels } from './research-map.ts'
import type { ReadtimeRecord } from './readtime.ts'
import { dayKey } from './readtime.ts'

/** Stances the model is allowed to assign on its own. */
export const AUTO_STANCES: readonly ResearchStance[] = ['borrows', 'background']

/** One paper the run should look at. */
export interface TaggingTarget {
  rel: string
  title: string
  /** First ~1200 chars of the paper's text (abstract lives here). */
  abstract: string
}

/** The model's answer for one paper. */
export interface TaggingVerdict {
  rel: string
  /** Question ids the paper serves (may be empty when nothing fits). */
  questionIds: string[]
  stance: ResearchStance
}

/** A tagging job's lifecycle. */
export type TaggingJobStatus = 'running' | 'done' | 'stopped' | 'failed'

/** Events a subscriber sees (single increasing `seq`, replayable). */
export type TaggingJobEvent =
  | { seq: number; kind: 'progress'; done: number; total: number; rel: string; verdict: TaggingVerdict | null }
  | { seq: number; kind: 'done'; tagged: number; skipped: number }
  | { seq: number; kind: 'stopped'; tagged: number }
  | { seq: number; kind: 'error'; message: string }

/** One in-flight tagging run. */
export interface TaggingJob {
  id: string
  cwd: string
  status: TaggingJobStatus
  done: number
  total: number
  tagged: number
  skipped: number
  events: TaggingJobEvent[]
  seq: number
  startedAt: number
  finishedAt: number | null
  error: string | null
}

/** An event before the host stamps its sequence number. */
export type TaggingEventInput =
  | { kind: 'progress'; done: number; total: number; rel: string; verdict: TaggingVerdict | null }
  | { kind: 'done'; tagged: number; skipped: number }
  | { kind: 'stopped'; tagged: number }
  | { kind: 'error'; message: string }

/** Progress snapshots kept per job (terminal events are never trimmed). */
export const TAGGING_PROGRESS_CAP = 200

/** Create a running job. */
export function createTaggingJob(id: string, cwd: string, total: number, nowMs: number): TaggingJob {
  return {
    id,
    cwd,
    status: 'running',
    done: 0,
    total,
    tagged: 0,
    skipped: 0,
    events: [],
    seq: 0,
    startedAt: nowMs,
    finishedAt: null,
    error: null,
  }
}

/** Append one event, trimming old progress frames but never terminal ones. */
export function appendTaggingEvent(job: TaggingJob, event: TaggingEventInput): TaggingJobEvent {
  job.seq += 1
  const stamped = { ...event, seq: job.seq } as TaggingJobEvent
  job.events.push(stamped)
  const progressCount = job.events.filter((e) => e.kind === 'progress').length
  if (progressCount > TAGGING_PROGRESS_CAP) {
    const excess = progressCount - TAGGING_PROGRESS_CAP
    let dropped = 0
    job.events = job.events.filter((e) => {
      if (e.kind === 'progress' && dropped < excess) {
        dropped += 1
        return false
      }
      return true
    })
  }
  return stamped
}

/** Move a job to its terminal state and stamp the summary counters. */
export function settleTaggingJob(
  job: TaggingJob,
  status: Exclude<TaggingJobStatus, 'running'>,
  nowMs: number,
  message?: string,
): void {
  if (job.status !== 'running') return
  job.status = status
  job.finishedAt = nowMs
  if (status === 'done') appendTaggingEvent(job, { kind: 'done', tagged: job.tagged, skipped: job.skipped })
  else if (status === 'stopped') appendTaggingEvent(job, { kind: 'stopped', tagged: job.tagged })
  else {
    const text = message ?? 'tagging failed'
    job.error = text
    appendTaggingEvent(job, { kind: 'error', message: text })
  }
}

/**
 * Snapshot for storage: a `running` job from a previous process is a lie (dsh
 * web restart kills the loop), so it is downgraded rather than replayed forever.
 */
export function taggingJobForStorage(job: TaggingJob): TaggingJob {
  if (job.status !== 'running') return job
  return { ...job, status: 'stopped', finishedAt: job.finishedAt ?? Date.now() }
}

/** Parse the model's JSON answer into verdicts, anchored to `targets`. */
export function parseTaggingResult(raw: string, targets: readonly TaggingTarget[], questions: readonly { id: string }[]): TaggingVerdict[] {
  const allowed = new Set(questions.map((q) => q.id))
  const byName = new Map(targets.map((target, index) => [index, target]))
  const json = sliceJsonArray(raw)
  if (json === null) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: TaggingVerdict[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const index = typeof record.i === 'number' ? record.i : typeof record.index === 'number' ? record.index : null
    if (index === null) continue
    const target = byName.get(index)
    if (target === undefined) continue
    const idsRaw = record.q ?? record.questions ?? record.questionIds
    const ids = Array.isArray(idsRaw)
      ? idsRaw.filter((id): id is string => typeof id === 'string' && allowed.has(id))
      : typeof idsRaw === 'string' && allowed.has(idsRaw) ? [idsRaw] : []
    if (ids.length === 0) continue
    const stanceRaw = typeof record.stance === 'string' ? record.stance : ''
    const stance: ResearchStance = (AUTO_STANCES as readonly string[]).includes(stanceRaw)
      ? stanceRaw as ResearchStance
      : 'background'
    out.push({ rel: target.rel, questionIds: [...new Set(ids)], stance })
  }
  return out
}

/** Pull the first JSON array out of a model reply that may be fenced/prosaic. */
function sliceJsonArray(raw: string): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fenced !== null ? fenced[1] : raw
  const start = body.indexOf('[')
  if (start < 0) return null
  let depth = 0
  for (let i = start; i < body.length; i += 1) {
    const ch = body[i]
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return body.slice(start, i + 1)
    }
  }
  return null
}

/** Build the prompt: existing questions only, index-anchored answers. */
export function buildTaggingPrompt(targets: readonly TaggingTarget[], map: ResearchMapFile): { system: string; user: string } {
  const anchors = new Map(map.anchors.map((a) => [a.id, a.label]))
  const questionLines = map.questions
    .map((q) => `- id=${q.id} | 锚层=${anchors.get(q.anchor) ?? q.anchor} | 问题=${q.text}`)
    .join('\n')
  const paperLines = targets
    .map((t, i) => `[${i}] 标题：${t.title}\n摘要：${t.abstract.slice(0, 1200)}`)
    .join('\n\n')
  const system = [
    '你是研究文献标注助手，把论文挂到用户已有的「研究问题」上。',
    '规则：',
    '1. 只能从给定的问题清单里选 id，禁止发明新问题；一个都不合适就返回空数组 q:[]。',
    '2. 每篇最多挂 2 个问题，只挂真正相关的问题，宁可少挂。',
    `3. stance 只能是 ${AUTO_STANCES.join(' / ')}：borrows=借用了它的方法或结论；background=提供了背景知识。`,
    '4. 只输出 JSON 数组，不要解释。格式：[{"i":0,"q":["q-xxxx"],"stance":"background"}]',
  ].join('\n')
  const user = `研究问题清单：\n${questionLines}\n\n待标注论文：\n\n${paperLines}`
  return { system, user }
}

/* ------------------------------------------------------------------ */
/* Weekly report (M4): the shareable artifact of 领域追溯.            */
/* ------------------------------------------------------------------ */

/** Durations are rendered as whole minutes; big numbers as hours+minutes. */
function humanMinutes(ms: number): string {
  const total = Math.round(ms / 60_000)
  if (total < 60) return `${total} 分钟`
  const hours = Math.floor(total / 60)
  const rest = total % 60
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`
}

/** ISO-ish week label for the Monday starting `dayKey`. */
function weekLabel(day: string): string {
  return day
}

/**
 * Render one week's research-map digest as markdown.
 *
 * Content rules (each answers a question a bare time total cannot):
 * - **where the time went** — top questions this week, with share and week-over-week delta
 * - **what emerged** — questions whose createdAt falls inside the week
 * - **what went cold** — questions past `QUESTION_IDLE_DAYS` that used to be active
 * - **anchor drift** — the 30d-vs-prior-30d shift, which is the "did I move" signal
 */
export function weeklyReport(
  map: ResearchMapFile,
  records: Readonly<Record<string, ReadtimeRecord>>,
  nowMs: number,
  days = 7,
): string {
  const fromKey = dayKey(nowMs - days * 86_400_000)
  const todayKey = dayKey(nowMs)
  const prevFromKey = dayKey(nowMs - 2 * days * 86_400_000)

  const anchorOf = new Map(map.questions.map((q) => [q.id, q.anchor]))
  const anchorLabel = new Map(map.anchors.map((a) => [a.id, a.label]))

  // this-week ms per question, and the previous week's for the delta
  const thisWeek = new Map<string, number>()
  const prevWeek = new Map<string, number>()
  let weekMs = 0
  let weekPaperSet = new Set<string>()
  for (const [rel, paper] of Object.entries(map.papers)) {
    if (!isLiveDocument(rel)) continue
    const record = records[rel]
    if (record === undefined) continue
    for (const [day, ms] of Object.entries(record.days)) {
      const isThis = day >= fromKey && day <= todayKey
      const isPrev = day >= prevFromKey && day < fromKey
      if (!isThis && !isPrev) continue
      if (isThis) {
        weekMs += ms
        weekPaperSet.add(rel)
      }
      for (const tag of paper.tags) {
        const bucket = isThis ? thisWeek : prevWeek
        bucket.set(tag.q, (bucket.get(tag.q) ?? 0) + ms)
      }
    }
  }

  const aggregates = new Map(aggregateQuestions(map, records, nowMs).map((row) => [row.questionId, row]))
  const ranked = [...thisWeek.entries()]
    .map(([qid, ms]) => ({ question: map.questions.find((q) => q.id === qid), ms }))
    .filter((row): row is { question: NonNullable<typeof row.question>; ms: number } => row.question !== undefined)
    .sort((a, b) => b.ms - a.ms)

  const lines: string[] = []
  lines.push(`# 研究地图周报 ${weekLabel(fromKey)} ~ ${weekLabel(todayKey)}`)
  lines.push('')
  if (weekMs === 0) {
    lines.push('本周没有打标论文的阅读记录。')
  } else {
    lines.push(`本周投入 **${humanMinutes(weekMs)}**，涉及 ${weekPaperSet.size} 篇有打标的论文。`)
    lines.push('')
    lines.push('## 时间去向')
    // A paper linked to several questions contributes its minutes to each row, so
    // the shares can sum past 100%. That is the intended semantics (attention per
    // question, not a zero-sum budget) — but it reads like broken arithmetic, so
    // say it out loud when it can actually happen this week.
    const multiLinked = Object.entries(map.papers).some(([rel, paper]) => {
      if (paper.tags.length <= 1) return false
      const record = records[rel]
      if (record === undefined) return false
      return Object.entries(record.days).some(([day, ms]) => ms > 0 && day >= fromKey && day <= todayKey)
    })
    if (multiLinked) lines.push('> 占比以本周总阅读时间为分母；一篇论文挂多个问题时会在多行重复计入，合计可能超过 100%。')
    lines.push('')
    for (const row of ranked.slice(0, 6)) {
      const share = Math.round((row.ms / weekMs) * 100)
      const prev = prevWeek.get(row.question.id) ?? 0
      const delta = row.ms - prev
      const deltaText = prev === 0 && delta > 0
        ? '新增投入'
        : delta === 0 ? '持平' : `${delta > 0 ? '+' : '−'}${humanMinutes(Math.abs(delta))}`
      lines.push(`- **${row.question.text}**（${anchorLabel.get(row.question.anchor) ?? row.question.anchor}）`
        + ` ${humanMinutes(row.ms)}，占 ${share}%，环比${deltaText}`)
    }
  }

  // what emerged: questions minted during this window
  // `createdAt` is the day the QUESTION was written, never derived from reading
  // data — so an old paper getting tagged today cannot fake a "new question".
  const emerged = map.questions.filter((q) => q.createdAt >= fromKey && q.createdAt <= todayKey)
  if (emerged.length > 0) {
    lines.push('')
    lines.push('## 本周新增的问题')
    for (const q of emerged) lines.push(`- ${q.text}（${anchorLabel.get(q.anchor) ?? q.anchor}）`)
  }

  // what went cold
  const cooling = [...aggregates.values()]
    .filter((row) => row.paperCount > 0 && row.idleDays >= QUESTION_IDLE_DAYS && row.totalMs > 0)
    .sort((a, b) => b.totalMs - a.totalMs)
  if (cooling.length > 0) {
    lines.push('')
    lines.push('## 冷却中的问题')
    for (const row of cooling.slice(0, 5)) {
      lines.push(`- ${row.text}：累计 ${humanMinutes(row.totalMs)}，已 ${row.idleDays} 天未读`)
    }
  }

  // anchor drift
  const migration = migrationTable(map, records, nowMs, 30).filter((row) => row.recentMs !== 0 || row.previousMs !== 0)
  if (migration.length > 0) {
    lines.push('')
    lines.push('## 锚层迁徙（近 30 天 vs 前 30 天）')
    for (const row of migration) {
      const arrow = row.deltaMs > 0 ? '↑' : row.deltaMs < 0 ? '↓' : '＝'
      lines.push(`- ${row.anchor.label}：${humanMinutes(row.previousMs)} → ${humanMinutes(row.recentMs)} ${arrow}`)
    }
  }

  const untagged = readDocumentRels(records).filter((rel) => map.papers[rel] === undefined)
  if (untagged.length > 0) {
    lines.push('')
    lines.push(`> 还有 ${untagged.length} 篇有阅读时间的论文没打标，追溯会漏掉这部分。`)
  }

  lines.push('')
  return lines.join('\n')
}
