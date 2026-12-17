/**
 * Article recommender for the reader: turn a research need into a ranked list
 * of candidate papers (with a reason each), then let the user pick what gets
 * downloaded into `library/tmp/`. Sources are pluggable adapters (arXiv +
 * Hugging Face Daily Papers today); a configurable query (sources, arXiv
 * categories, time window, candidate count) drives the fetch, a prompt-based
 * ranker scores and orders the candidates against the user's stated focus,
 * and the downloaded files follow the paper-inbox naming convention
 * (`<short-title>-<id>.pdf`).
 *
 * Downloading is a separate, explicit step — nothing lands in tmp/ unless the
 * user picks it. "Give me another batch": every surfaced paper id is recorded
 * in a per-workspace recall store and excluded on the next run, so batches
 * never repeat until the recall is reset.
 *
 * The ranking uses the DSH-configured chat model (LlmService) — a couple of
 * calls per request (query translation + scoring), consuming real quota.
 * Downloads are plain HTTPS fetches to arXiv. All writes stay inside the
 * gated `library/tmp/` directory.
 * @module dsh-reader/host/recommend
 */

import { createHash } from 'node:crypto'
import { createWriteStream, promises as fs } from 'node:fs'
import type { Dirent } from 'node:fs'
import path from 'node:path'
import type { RecommendConfig, RecommenderCandidate, RecommendPick, RecommendPickResult, RecommendRoundResult, ReaderTemplateKey } from '../core/types.ts'
import { matchCandidatesToLibrary, type LibraryPaper } from '../core/library-match.ts'
import { MAX_SEED_TITLES, normalizeSeedTitles } from '../core/seeds.ts'
import { fetchSemanticScholarCandidates, fetchSemanticScholarSimilar } from './semantic-scholar.ts'
import { LIBRARY_DIR_NAME } from './library.ts'
import { FORMULA_RULE, LANGUAGE_RULE, READER_TEMPLATES, type LlmService } from './llm.ts'
import { isPathInside, type WorkspaceGate } from './gate.ts'
import { describeFetchError } from './net.ts'
import { defaultReaderStorageDir } from './storage-dir.ts'

// ─── paper records & sources ───────────────────────────────────────────────

/** One candidate paper fetched from a source. */
export interface PaperRecord {
  id: string
  source: 'arxiv' | 'hf-daily' | 'semantic-scholar'
  title: string
  authors: string
  published: string
  abstract: string
  absUrl: string
  pdfUrl: string
  /** True for the exact paper a 'precise' query is anchored on. */
  isTarget?: boolean
  /** Venue as reported by a citation-aware source (Semantic Scholar). */
  venue?: string
  /** Citation count as reported by a citation-aware source. */
  citationCount?: number
}

/**
 * How tightly one arXiv query is constrained — the "coarse to fine" ladder.
 *
 * `loose` keeps the historical shape (the verbatim phrase OR its high-signal
 * words) and only works because it is now *relevance-sorted*: measured on the
 * live API, a `tactile representation learning` need matches 71358 papers and
 * date-sorting that pool returns Gaussian-Splatting and sentiment-analysis
 * papers. `medium` ANDs the phrase's signal words inside title/abstract, which
 * drops the same need to 238 hits that are all on topic. `strict` requires the
 * verbatim phrase in title/abstract (19 hits for the same need).
 *
 * Each level is *additive*, never a replacement: the levels return largely
 * disjoint papers (measured: loose 25 on-target, medium adds 18, strict adds
 * 4), so the round loop walks them in order instead of widening the net.
 */
export type RecallLevel = 'loose' | 'medium' | 'strict'

/** The ladder, coarse → fine. */
export const RECALL_LADDER: readonly RecallLevel[] = ['loose', 'medium', 'strict']

/** arXiv `sortBy` values the recommender uses. */
export type ArxivSort = 'relevance' | 'submittedDate'

/** Configurable query options handed to a source. */
export interface SourceQuery {
  phrases: string[]
  categories: string[]
  timeWindowDays: number
  maxCandidates: number
  /** Which rung of the coarse→fine ladder this query sits on (default loose). */
  level?: RecallLevel
  /** arXiv sort order (default relevance — see `RECALL_LADDER`). */
  sortBy?: ArxivSort
  /**
   * In 'precise' mode: an exact title to fetch verbatim first (no keyword OR),
   * marked isTarget when found. Keeps the anchor paper in the pool even when
   * the keyword-OR recall drifts to broad neighbours.
   */
  preciseTitle?: string
  /**
   * AND a survey/review title filter into EVERY topic query. Set by the
   * recommender when the need asks for a survey: each phrase is fetched as its
   * own query, so without this flag the topic queries would still come back
   * with ten thousand unconstrained hits.
   */
  typeFilter?: boolean
}

/** A pluggable paper source. */
export interface PaperSource {
  id: 'arxiv' | 'hf-daily' | 'semantic-scholar'
  label: string
  fetchCandidates(query: SourceQuery, signal?: AbortSignal): Promise<PaperRecord[]>
}

/** Hard cap on how many ranked candidates are ever carried to the final list. */
const RANK_LIMIT = 30

/**
 * How many candidates the first pass pulls out of arXiv — the funnel's mouth.
 *
 * Measured: `max_results=1000` costs ~2.5 MB / ~6 s and is one HTTP call, so
 * the pool is free (no model spend). It matters because arXiv's relevance sort
 * has *already* ranked the topic: for a `visuotactile world model` need, 97% of
 * the top-1000 have the topic word in the title. Taking only the top 30 threw
 * away 97% of a list the API had already ordered for us.
 */
const DEFAULT_POOL_SIZE = 1000
const MIN_POOL_SIZE = 100
const MAX_POOL_SIZE = 2000

/** HF Daily is a stream, not an index: keep its share of the pool small. */
const HF_POOL_SIZE = 40

/** How many candidates one title-screening model call reads. */
const TITLE_BATCH = 100

/**
 * How many candidates reach the (expensive) abstract ranking. The title screen
 * is ~10x cheaper per candidate than the abstract pass, so the funnel spends
 * its budget there: measured 120 titles = 3.3k prompt / 148 completion, while
 * 20 abstracts already cost 2.1k prompt / 2.3k completion.
 */
const RANK_BUDGET = 120

/**
 * Of `RANK_BUDGET`, how many seats are reserved for the local safety net.
 *
 * The title screen has real recall loss — measured on a 500-candidate pool it
 * skipped "Visuotactile Affordances for Cloth Manipulation" and "Tac2Real".
 * The net re-adds candidates whose title carries a word that is RARE in this
 * pool (a coined/technical term is what the model tends to skip over), so a
 * model miss cannot silently drop a whole sub-topic.
 */
const NET_QUOTA = 30

/** A title word is "rare" when fewer than this share of the pool has it. */
const RARE_TITLE_SHARE = 0.1

/** A rescue round's pool (only run when the funnel under-delivers). */
const RESCUE_POOL_SIZE = 200

/**
 * Minimum time window for a SURVEY hunt's rescue rungs (3 years).
 *
 * Reviews are retrospective by nature: with the user's usual 90-day window the
 * `medium` / `strict` rungs have essentially nothing to dig up, so the type
 * filter was applied to a pool that could not contain its target.
 */
const SURVEY_RESCUE_WINDOW_DAYS = 1095

/**
 * Per-rung fetch budget for the RESCUE rounds (the ladder is no longer the
 * main path — the funnel is — but `medium` / `strict` still dig out papers the
 * wide pool's title screen missed).
 */
const LEVEL_BUDGET: Record<RecallLevel, number> = { loose: 30, medium: RANK_LIMIT, strict: 20 }

/** Progress wording per rung (host already emits Chinese progress strings). */
const LEVEL_LABEL: Record<RecallLevel, string> = {
  loose: '粗召回（宽式 OR，按相关度）',
  medium: '收窄（实词全 AND，标题/摘要）',
  strict: '精查（短语精确匹配，标题/摘要）',
}

/**
 * Which title terms deserve a safety net: the ones only a small slice of THIS
 * pool carries.
 *
 * Two sources, because a whole sub-topic can be lost either way:
 * - the **query's own signal words** — a word in most titles ("world" for a
 *   world-model need) identifies nothing, but one in a few does;
 * - the **pool's distinctive tokens** — a sub-topic worded differently from the
 *   query (a coined system name, an alternative phrasing) is exactly what a
 *   skimming title screen drops, and it is invisible to the first rule.
 *
 * The net then keeps one representative of each, so no sub-topic can vanish
 * silently.
 */
export function rareTitleTerms(candidates: readonly PaperRecord[], extraWords: readonly string[] = [], share = RARE_TITLE_SHARE): Set<string> {
  const total = candidates.length
  const titles = candidates.map((record) => record.title.toLowerCase())
  // Too small a pool for a share to mean anything: keep every query word.
  const threshold = total < 50 ? Number.POSITIVE_INFINITY : share
  const rare = new Set<string>()
  for (const word of new Set(extraWords)) {
    if (word === '') continue
    // Substring match so a query word also covers its compounds.
    const hits = titles.filter((title) => title.includes(word)).length
    if (hits / Math.max(1, total) < threshold) rare.add(word)
  }
  const counts = new Map<string, number>()
  for (const title of titles) {
    for (const token of new Set(title.split(/[^a-z0-9]+/))) {
      if (token.length < 5) continue
      counts.set(token, (counts.get(token) ?? 0) + 1)
    }
  }
  for (const [token, count] of counts) {
    if (count / Math.max(1, total) < threshold) rare.add(token)
  }
  return rare
}

/** Extract `{"i":…}`-style index arrays a title-screen reply may use. */
export function parseTitlePicks(raw: string, count: number): number[] {
  const json = sanitizeJsonLiterals(raw)
  const start = json.indexOf('[')
  const end = json.lastIndexOf(']')
  const candidates: unknown[] = []
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(json.slice(start, end + 1)) as unknown
      if (Array.isArray(parsed)) candidates.push(...parsed)
    } catch {
      // fall through to the bracket scan
    }
  }
  if (candidates.length === 0) {
    for (const match of json.matchAll(/\d+/g)) candidates.push(Number(match[0]))
  }
  const out: number[] = []
  for (const item of candidates) {
    // Accept both a bare index and an object that carries one.
    const value = typeof item === 'number'
      ? item
      : typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).i === 'number'
        ? (item as Record<string, number>).i!
        : Number.NaN
    if (Number.isInteger(value) && value >= 0 && value < count && !out.includes(value)) out.push(value)
  }
  return out
}

/** One scoring batch — ≥40 candidates in a single model call dilutes attention. */
const RANK_CHUNK = 20

/**
 * How many model calls run at once.
 *
 * The funnel issues many small, independent calls (11 title batches + 6 rank
 * batches for a 1000-paper pool). Serially that measured **476 s** end to end;
 * the gateway itself is fast (a title batch answers in ~2.8 s, and four
 * concurrent calls finish in ~2.1 s), so the wall time was pure waiting. Four
 * in flight is what the gateway was measured to absorb comfortably.
 */
const MODEL_CONCURRENCY = 4

/** Run `task` over `items` with bounded concurrency, preserving input order. */
async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await task(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Quality gate from the reader's agreed evaluation standard: papers whose AI
 * relevance score is at or below this are dropped before anything is shown.
 */
const MIN_KEEP_SCORE = 30

/**
 * Cap on remembered "already surfaced" ids per workspace. Large enough that
 * "another batch" feels non-repeating, small enough that the recall never
 * grows past the set of papers a source can realistically hand back.
 */
const MAX_RECALL_IDS = 200

/** Per-workspace recall store (surfaced ids) so “another batch” never repeats. */
interface RecallFile {
  visitedIds: string[]
}

const ARXIV_API = 'https://export.arxiv.org/api/query'
const HF_DAILY_API = 'https://huggingface.co/api/daily_papers'

/**
 * Retry budget for one arXiv call.
 *
 * A 1000-result request occasionally answers `HTTP 500` or stalls past 50s
 * (both observed while measuring this feature), so a single attempt would make
 * the whole funnel fail intermittently. 429 (per-IP throttle) is retried too.
 */
const ARXIV_MAX_ATTEMPTS = 3
const ARXIV_RETRY_BASE_MS = 1500

/**
 * Minimum spacing between arXiv API calls.
 *
 * The ladder multiplies the number of calls (per level: one per phrase), and
 * arXiv throttles by egress IP — a shared campus/proxy IP hits 429 easily. The
 * probes behind this feature measured reliable responses with ~1.2s spacing.
 */
const ARXIV_MIN_INTERVAL_MS = 1200
let arxivNextSlot = 0

/** Serialise arXiv calls onto a ≥ARXIV_MIN_INTERVAL_MS grid. */
async function arxivThrottle(): Promise<void> {
  const now = Date.now()
  const wait = Math.max(0, arxivNextSlot - now)
  arxivNextSlot = Math.max(now, arxivNextSlot) + ARXIV_MIN_INTERVAL_MS
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
}

// ─── arXiv source ──────────────────────────────────────────────────────────

/** Split an Atom XML response into entry chunks. */
export function splitAtomEntries(xml: string): string[] {
  const out: string[] = []
  let from = 0
  while (true) {
    const start = xml.indexOf('<entry>', from)
    if (start < 0) break
    const end = xml.indexOf('</entry>', start)
    if (end < 0) break
    out.push(xml.slice(start, end + '</entry>'.length))
    from = end + '</entry>'.length
  }
  return out
}

/** Extract one field from an Atom entry (first match, XML-unescaped). */
export function atomField(entry: string, tag: string): string {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(entry)
  if (match === null) return ''
  return match[1]?.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim() ?? ''
}

/**
 * Every author of one Atom entry, comma-separated.
 *
 * arXiv emits one `<author><name>…</name></author>` per author, so the generic
 * `atomField` (non-global regex) returned only the FIRST — the card and the
 * scorer both treat the field as a list, and `bias: 'classic'` leans on it.
 */
export function atomAuthors(entry: string): string {
  const names: string[] = []
  for (const match of entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)) {
    const name = atomField(`<name>${match[1] ?? ''}</name>`, 'name')
    if (name !== '') names.push(name)
  }
  return names.join(', ')
}

/**
 * arXiv's own `submittedDate:[…]` range clause, or '' when unbounded.
 *
 * This is what makes the panel's "time window" mean what it says. The window
 * used to be applied *client-side*, after fetching a date-sorted batch — and
 * only on the extra recency pass, so the 1000-paper main pool ignored it
 * entirely. Measured, pushing the range into the query AND-keeps the relevance
 * sort working: for a `visuotactile world model` need in cs.RO the pool goes
 * 17077 → **1492** for a 90-day window while the top hits are unchanged
 * (Compact Visuotactile World Models / TACO / FeelWorld), whereas date-sorting
 * the same windowed query returns pure noise. So: hard filter on the server,
 * relevance order on the client.
 */
export function arxivDateRange(days: number, now: number = Date.now()): string {
  if (!Number.isFinite(days) || days <= 0) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  // arXiv's range is inclusive, so the upper bound must be the day's LAST minute.
  // `…TO <today>0000` (the previous shape) ended the window at 00:00 today, which
  // silently excluded every paper submitted during the current day — a "近 7 天"
  // search was really "6 days plus one instant".
  const stamp = (date: Date, end = false): string =>
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${end ? '2359' : '0000'}`
  return `submittedDate:[${stamp(new Date(now - days * 86_400_000))} TO ${stamp(new Date(now), true)}]`
}

/** Run one arXiv query (a single phrase + categories) and parse its entries. */
async function fetchArxivOne(
  query: SourceQuery,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
  exactOnly = false,
): Promise<PaperRecord[]> {
  const level = query.level ?? 'loose'
  const sortBy: ArxivSort = query.sortBy ?? 'relevance'
  const base = exactOnly
    ? buildArxivExactSearch(query.phrases)
    : buildArxivSearch(query.phrases, query.categories, query.typeFilter, level)
  // The time window is ANDed in on arXiv's side so `max_results` is spent on
  // in-window papers — a client-side filter would fetch out-of-window papers
  // first and then throw the budget away.
  const range = arxivDateRange(query.timeWindowDays)
  const search = [base, range].filter((part) => part !== '').join(' AND ')
  if (search === '') return []
  const url = new URL(ARXIV_API)
  url.searchParams.set('search_query', search)
  url.searchParams.set('max_results', String(query.maxCandidates))
  url.searchParams.set('sortBy', sortBy)
  url.searchParams.set('sortOrder', 'descending')
  let response: Response | null = null
  let failure = ''
  for (let attempt = 1; attempt <= ARXIV_MAX_ATTEMPTS; attempt += 1) {
    await arxivThrottle()
    try {
      const current = await fetchImpl(url.toString(), { signal })
      // arXiv throttles by source IP, and a shared campus/proxy egress hits this
      // constantly — as does the occasional transient 5xx on a big request.
      if (current.status === 429 || current.status >= 500) {
        failure = current.status === 429
          ? 'arXiv 检索被限流（429，按出口 IP 计）'
          : `arxiv api ${current.status}`
        if (attempt < ARXIV_MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, ARXIV_RETRY_BASE_MS * attempt))
          continue
        }
        throw new Error(current.status === 429 ? `${failure}，请稍后重试或更换代理出口` : failure)
      }
      response = current
      break
    } catch (error) {
      // A real abort must propagate immediately; anything else gets a retry.
      if (signal?.aborted === true) throw error
      if (attempt >= ARXIV_MAX_ATTEMPTS) throw error
      failure = error instanceof Error ? error.message : String(error)
      await new Promise((resolve) => setTimeout(resolve, ARXIV_RETRY_BASE_MS * attempt))
    }
  }
  if (response === null) throw new Error(failure === '' ? 'arxiv api 无响应' : failure)
  if (!response.ok) throw new Error(`arxiv api ${response.status}`)
  const xml = await response.text()
  const records: PaperRecord[] = []
  for (const entry of splitAtomEntries(xml)) {
    const id = (atomField(entry, 'id') || '').split('/abs/').pop() ?? ''
    const published = atomField(entry, 'published').slice(0, 10)
    if (id === '' || atomField(entry, 'title') === '') continue
    records.push({
      id,
      source: 'arxiv',
      title: atomField(entry, 'title'),
      authors: atomAuthors(entry),
      published,
      abstract: atomField(entry, 'summary'),
      absUrl: `https://arxiv.org/abs/${id}`,
      pdfUrl: `https://arxiv.org/pdf/${id}`,
    })
  }
  return records
}

/**
 * Fetch arXiv candidates for one set of phrases at one rung of the ladder.
 *
 * Each phrase is queried as its own sub-topic (separate arXiv call) so a
 * multi-class need — "force arrays + GelSight + e-skin + magnetic" — gets quota
 * per category instead of one big combined query drowning the rarer ones;
 * results are merged and de-duped. `query.level` / `query.sortBy` are carried
 * into every sub-query, so one call == one rung of the coarse→fine ladder.
 */
export async function fetchArxivCandidates(
  query: SourceQuery,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<PaperRecord[]> {
  const phrases = (query.phrases ?? []).map((p) => p.trim()).filter((p) => p !== '')
  const byId = new Map<string, PaperRecord>()
  // Precise mode: anchor on the exact cited title first, verbatim (no keyword
  // OR), so the target paper is always in the pool even when keyword recall
  // drifts to broad neighbours. Matched records are flagged isTarget.
  if (query.preciseTitle !== undefined && query.preciseTitle.trim() !== '') {
    const exactQuery: SourceQuery = { ...query, phrases: [query.preciseTitle], maxCandidates: Math.min(query.maxCandidates, 8) }
    const exact = await fetchArxivOne(exactQuery, signal, fetchImpl, true)
    for (const record of exact) {
      byId.set(record.id, { ...record, isTarget: true })
    }
  }
  if (phrases.length === 0) return [...byId.values()].slice(0, query.maxCandidates)
  const remaining = query.maxCandidates - byId.size
  if (remaining <= 0) return [...byId.values()].slice(0, query.maxCandidates)
  // A publication-type phrase ("survey") is a FILTER, not a sub-topic: it must
  // be ANDed into every topic query rather than queried on its own (a bare
  // `all:survey` returns everything, which is how a 19-hit survey search turned
  // into a 10k-hit firehose).
  const typeFilter = query.typeFilter === true || wantsPublicationType(phrases)
  const topicPhrases = phrases.filter((phrase) => !isPublicationTypePhrase(phrase))
  // Topic phrases each get their own query; a type-only need issues exactly one
  // filter-only query (empty phrase list + the type filter).
  const jobs: string[][] = topicPhrases.length > 0 ? topicPhrases.map((phrase) => [phrase]) : [[]]
  const perTopic = Math.max(4, Math.ceil(remaining / jobs.length))
  for (const job of jobs) {
    const subQuery: SourceQuery = { ...query, phrases: job, typeFilter, maxCandidates: perTopic }
    for (const record of await fetchArxivOne(subQuery, signal, fetchImpl)) {
      if (!byId.has(record.id)) byId.set(record.id, record)
    }
  }
  return [...byId.values()].slice(0, query.maxCandidates)
}

// ─── HF Daily Papers source ────────────────────────────────────────────────

/**
 * Words without signal for a coarse keyword filter ("a", "the", "for", …).
 * Kept conservative so no distinctive topic word is ever dropped.
 */
const COARSE_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'to', 'from',
  'at', 'by', 'via', 'over', 'under', 'its', 'their', 'our', 'this', 'that',
  'is', 'are', 'was', 'were', 'be', 'been', 'as', 'it', 'we', 'can', 'do',
])

/** Split a phrase into lowercase topic words, dropping stopwords. */
export function coarsePhraseWords(phrase: string): string[] {
  return phrase
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '' && !COARSE_STOPWORDS.has(word))
}

/**
 * Generic domain words that add little recall signal on arXiv (any paper may
 * mention "force" / "sensing" / "model"). Excluding them keeps the keyword-OR
 * recall boost tight — otherwise a long descriptive phrase would drag in every
 * recent paper that happens to use a generic word.
 */
const ARXIV_GENERIC_WORDS = new Set([
  'force', 'based', 'vision', 'arrays', 'array', 'sensing', 'sensor',
  'flexible', 'learning', 'model', 'models', 'system', 'systems', 'data',
  'method', 'methods', 'approach', 'framework', 'towards', 'toward', 'using',
  'use', 'real', 'large', 'multi', 'new', 'object', 'objects', 'robot',
  'robots', 'task', 'tasks', 'paper', 'deep', 'neural', 'networks', 'network',
])

/**
 * High-signal words of a phrase for the arXiv keyword-OR recall boost.
 * Stopwords and generic domain words are dropped; short tokens are skipped.
 */
export function arxivPhraseWords(phrase: string): string[] {
  return coarsePhraseWords(phrase)
    .filter((word) => word.length >= 4 && !ARXIV_GENERIC_WORDS.has(word))
    .slice(0, 5)
}

/**
 * How many signal words a phrase must have before it is treated as a whole
 * paper TITLE rather than a topic phrase. Titles carry coined model names
 * (`ViTacFormer`, `RETRO`) that occur in exactly one record, so ANDing them
 * matches nothing — measured: the AND form of a full title returns 0-1 hits.
 */
const TITLE_PHRASE_WORDS = 5

/** Whether a phrase reads as a whole paper title instead of a topic phrase. */
export function isTitleLikePhrase(phrase: string): boolean {
  return phrase.includes(' ') && arxivPhraseWords(phrase).length >= TITLE_PHRASE_WORDS
}

/**
 * One phrase's group expression at a given rung of the ladder.
 *
 * - `loose` — the historical `(all:"phrase" OR all:w1 OR …)`. Kept as the
 *   recall net, but ONLY ever issued relevance-sorted: date-sorting this pool
 *   is what returned Gaussian-Splatting papers for a tactile need.
 * - `medium` — the signal words ARE the query, ANDed inside title/abstract.
 *   `representation` stops being a noise amplifier once `tactile` must also be
 *   present. A title-like phrase cannot be ANDed (see `TITLE_PHRASE_WORDS`), so
 *   it degrades to the loose shape restricted to ti/abs.
 * - `strict` — the verbatim phrase in title/abstract, i.e. papers that name
 *   the topic itself.
 */
export function arxivPhraseGroup(phrase: string, level: RecallLevel = 'loose'): string {
  const trimmed = phrase.trim()
  const words = trimmed.includes(' ') ? arxivPhraseWords(trimmed) : []
  if (level === 'strict') return `(ti:"${trimmed}" OR abs:"${trimmed}")`
  if (level === 'medium') {
    if (words.length === 0) return `(ti:"${trimmed}" OR abs:"${trimmed}")`
    if (words.length >= TITLE_PHRASE_WORDS) {
      return `(ti:"${trimmed}" OR abs:"${trimmed}" OR ${words.map((word) => `ti:${word} OR abs:${word}`).join(' OR ')})`
    }
    return words.map((word) => `(ti:${word} OR abs:${word})`).join(' AND ')
  }
  const exact = trimmed.includes(' ') ? `all:"${trimmed}"` : `all:${trimmed}`
  const terms = [exact, ...words.map((word) => `all:${word}`)]
  return terms.length === 1 ? terms[0] : `(${terms.join(' OR ')})`
}

/**
 * Words that name the KIND of paper rather than a topic.
 *
 * These must never be OR'd into the topic group: `... OR all:survey` turned a
 * "综述" search into "anything mentioning the topic OR anything mentioning
 * survey" — measured against arXiv, 10035 hits instead of 19, which is why the
 * ranker had to sift 80 mostly-irrelevant papers and surfaced two 32-point
 * leftovers. They become a title-field AND filter instead (see
 * `buildArxivSearch`).
 */
const PUBLICATION_TYPE_WORDS = new Set([
  'survey', 'surveys', 'review', 'reviews', 'overview', 'overviews',
  'tutorial', 'tutorials', 'taxonomy', 'systematic review', 'literature review',
  'survey paper', 'review paper', 'state of the art', '综述', '回顾', '研究进展', '文献综述',
])

/** The arXiv title filter used when the need asks for a survey-like paper. */
const PUBLICATION_TYPE_FILTER = '(ti:survey OR ti:review OR ti:overview OR ti:tutorial)'

/**
 * Whether one search phrase names a publication type ("survey" / "综述") rather
 * than a topic. Trailing filler ("survey paper") is ignored.
 */
export function isPublicationTypePhrase(phrase: string): boolean {
  const normalized = phrase.trim().toLowerCase().replace(/[.。!！]+$/, '').replace(/\s+/g, ' ')
  if (normalized === '') return false
  return PUBLICATION_TYPE_WORDS.has(normalized)
}

/** Whether the phrase list asks for survey-like literature. */
export function wantsPublicationType(phrases: readonly string[]): boolean {
  return phrases.some(isPublicationTypePhrase)
}

/**
 * Verbatim exact-phrase arXiv query (no keyword OR, no categories) — used by
 * the 'precise' mode to anchor on the exact cited title without letting broad
 * keyword recall drown it out. Each phrase becomes `all:"phrase"` OR'd.
 */
export function buildArxivExactSearch(phrases: readonly string[]): string {
  const groups = phrases
    .map((p) => p.trim())
    .filter((p) => p !== '')
    .map((p) => (p.includes(' ') ? `all:"${p}"` : `all:${p}`))
  return groups.length === 0 ? '' : groups.length === 1 ? groups[0] : `(${groups.join(' OR ')})`
}

/**
 * Build an arXiv search query string from phrases + categories + ladder rung.
 *
 * Topic phrases are alternatives (OR within the group): a paper matching any
 * one may be a candidate. HOW that group is written depends on `level` — see
 * `arxivPhraseGroup`; the ladder is what fixes the "not on topic" complaint.
 *
 * A phrase that names a publication TYPE is pulled out of that OR and ANDed in
 * as a title filter instead (`(ti:survey OR ti:review OR …)`), which is what
 * makes "力触仿真的综述" return reviews rather than a firehose.
 *
 * Categories are OR'd so selecting several never narrows the intersection to
 * zero. Groups join with AND. A type-only phrase list (no topic) still works:
 * it yields surveys within the selected categories.
 */
export function buildArxivSearch(
  phrases: readonly string[],
  categories: readonly string[],
  typeFilter: boolean = wantsPublicationType(phrases),
  level: RecallLevel = 'loose',
): string {
  const parts: string[] = []
  const phraseList = phrases.map((p) => p.trim()).filter((p) => p !== '')
  const catList = categories.map((c) => c.trim()).filter((c) => c !== '')
  const topicList = phraseList.filter((phrase) => !isPublicationTypePhrase(phrase))
  if (topicList.length > 0) {
    const groups = topicList.map((phrase) => arxivPhraseGroup(phrase, level))
    parts.push(groups.length === 1 ? groups[0] : `(${groups.join(' OR ')})`)
  }
  if (typeFilter || topicList.length !== phraseList.length) parts.push(PUBLICATION_TYPE_FILTER)
  if (catList.length > 0) {
    const catExpr = catList.map((c) => `cat:${c}`)
    parts.push(catExpr.length === 1 ? catExpr[0] : `(${catExpr.join(' OR ')})`)
  }
  return parts.join(' AND ')
}

/**
 * Cheap, zero-cost relevance gate for sources that fetch a *stream* (HF Daily
 * is the recent top-papers feed — not queryable server-side).
 *
 * A paper is kept when its title + abstract carry **at least two different topic
 * words**, or one of the phrases verbatim. The old rule was "any single word",
 * which let almost the whole feed through: for a `tactile representation
 * learning` need, 29 of 50 daily papers passed — via `learning`, a word that says
 * nothing about the topic (measured: *Learning to Discover Interesting
 * Mathematics*). The bar falls back to one word only when nothing reaches two, so
 * a thin day still reaches the ranker instead of dead-ending on an empty pool.
 */
export function coarseFilterPapers(
  records: readonly PaperRecord[],
  phrases: readonly string[],
): PaperRecord[] {
  // A publication-type word ("survey") is not a topic: keeping it would let
  // every unrelated survey through the coarse gate.
  const topicPhrases = phrases.filter((phrase) => !isPublicationTypePhrase(phrase))
  const words = [...new Set(topicPhrases.flatMap(coarsePhraseWords))]
  if (words.length === 0) return [...records]
  const verbatim = topicPhrases
    .map((phrase) => phrase.trim().toLowerCase())
    .filter((phrase) => phrase.includes(' '))
  /** Distinct topic words this record carries (a verbatim phrase counts as all). */
  const hits = (record: PaperRecord): number => {
    const text = `${record.title} ${record.abstract}`.toLowerCase()
    if (verbatim.some((phrase) => text.includes(phrase))) return words.length
    let count = 0
    for (const word of words) if (text.includes(word)) count += 1
    return count
  }
  const scored = records.map((record) => ({ record, count: hits(record) }))
  const required = Math.min(2, words.length)
  const kept = scored.filter((entry) => entry.count >= required)
  if (kept.length > 0) return kept.map((entry) => entry.record)
  const loose = scored.filter((entry) => entry.count >= 1)
  return loose.length > 0 ? loose.map((entry) => entry.record) : [...records]
}

/** Fetch candidates from the Hugging Face Daily Papers endpoint. */
export async function fetchHfDailyCandidates(
  query: SourceQuery,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<PaperRecord[]> {
  const url = new URL(HF_DAILY_API)
  url.searchParams.set('limit', String(Math.min(query.maxCandidates, 50)))
  if (query.timeWindowDays > 0) {
    const since = new Date(Date.now() - query.timeWindowDays * 86_400_000).toISOString().slice(0, 10)
    url.searchParams.set('since', since)
  }
  const response = await fetchImpl(url.toString(), { signal })
  if (!response.ok) throw new Error(`hf daily ${response.status}`)
  const payload = await response.json() as unknown
  if (!Array.isArray(payload)) return []
  const out: PaperRecord[] = []
  for (const item of payload) {
    const paper = (typeof item === 'object' && item !== null ? (item as Record<string, unknown>).paper : undefined) as Record<string, unknown> | undefined
    if (paper === undefined) continue
    const title = typeof paper.title === 'string' ? paper.title : ''
    const id = typeof paper.id === 'string' ? paper.id : ''
    if (title === '' || id === '') continue
    const authors = Array.isArray(paper.authors)
      ? (paper.authors as Array<Record<string, unknown>>).map((a) => (typeof a.name === 'string' ? a.name : '')).join(', ')
      : ''
    const abstract = typeof paper.summary === 'string' && paper.summary.trim() !== ''
      ? paper.summary
      : typeof paper.abstract === 'string' ? paper.abstract : ''
    out.push({
      id,
      source: 'hf-daily',
      title,
      authors,
      published: typeof paper.publishedAt === 'string' ? paper.publishedAt.slice(0, 10) : '',
      abstract,
      absUrl: `https://arxiv.org/abs/${id}`,
      pdfUrl: `https://arxiv.org/pdf/${id}`,
    })
  }
  // HF Daily is a topical mix (cyber, world models, pure RL, …) unrelated to
  // the need — coarse-gate by the search phrases *before* any model spend, so
  // the ranker only sees plausibly relevant candidates.
  return coarseFilterPapers(out, query.phrases)
}

// ─── naming ────────────────────────────────────────────────────────────────

/** Build the tmp filename per the paper-inbox convention (short title-id). */
export function paperFileName(title: string, id: string): string {
  const words: string[] = []
  for (const word of title.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word !== '') words.push(word)
  }
  const core = words.slice(0, 6).join('-').slice(0, 60)
  // The id arrives from the client (`papers[].id`), so it is NOT trusted: keep it
  // to filename-safe characters, which removes every path separator and makes
  // `id: 'x/../../知识库/pwn'` land harmlessly inside tmp/ instead of escaping.
  const safeId = id.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 80)
  return `${core !== '' ? core : 'paper'}-${safeId !== '' ? safeId : 'unknown'}.pdf`
}

/**
 * Does this buffer end like a complete PDF?
 *
 * Three papers in `library/tmp/` were once written out truncated (32%, 68% and
 * 94% of their real size) and every open of them failed with "Invalid PDF
 * structure". A PDF's cross-reference table and trailer live at the *end* of
 * the file, so a download that stopped early is missing `%%EOF` entirely while
 * still starting with `%PDF-` — which is why the existing header check let it
 * through. Checking the tail is the cheap test that actually catches it
 * (conforming PDFs keep `%%EOF` within the last 1 KB; the window is generous).
 *
 * @param bytes - the downloaded payload.
 */
export function looksLikeCompletePdf(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 32) return false
  const tail = bytes.subarray(Math.max(0, bytes.byteLength - 4096))
  // latin1 keeps this a byte-for-byte scan, so binary trailer bytes cannot throw.
  return new TextDecoder('latin1').decode(tail).includes('%%EOF')
}

/**
 * The same verdict for a file already on disk.
 *
 * Reads only the tail, so re-validating a 20 MB paper costs one 4 KB read
 * instead of loading it into memory.
 *
 * @param target - absolute path to test.
 * @param size - its size in bytes (the caller has already stat'ed it).
 */
async function fileEndsLikeCompletePdf(target: string, size: number): Promise<boolean> {
  const window = Math.min(4096, size)
  if (window < 32) return false
  try {
    const handle = await fs.open(target, 'r')
    try {
      const buffer = new Uint8Array(window)
      await handle.read(buffer, 0, window, size - window)
      return looksLikeCompletePdf(buffer)
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

/**
 * Hosts a picked paper may be downloaded from.
 *
 * The download is a plain server-side fetch of a client-supplied URL, so without
 * a list it was an open proxy: any address (including the local network) could be
 * fetched and its body written into the library. Only the sources this reader
 * actually talks to are allowed.
 */
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'arxiv.org',
  'export.arxiv.org',
  'huggingface.co',
  'openreview.net',
  // Semantic Scholar's own open-access mirror. Everything else an S2 candidate
  // points at stays view-only: the card can open it, the host will not fetch it.
  'pdfs.semanticscholar.org',
])

/** Whether a pick's `pdfUrl` is a plain HTTPS URL on an allowed host. */
export function isAllowedPdfUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && ALLOWED_DOWNLOAD_HOSTS.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** Refuse absurdly large bodies instead of streaming them into the library. */
const MAX_PDF_BYTES = 80 * 1024 * 1024

/**
 * Floor and ceiling for one paper's transfer, in milliseconds.
 *
 * The old rule was a flat 90 s, which quietly encoded an assumption about
 * bandwidth: 90 s only finishes a 25 MB paper when the link sustains 285 KB/s.
 * Measured from this machine, arXiv serves through a SIN CDN edge at 20–75 KB/s
 * (25 MB ÷ 50 KB/s ≈ 8.5 min) for the *same* file whose DNS/TLS/TTFB are all
 * fast — so the flat timeout failed every large paper while small ones passed,
 * which reads to a user as "downloads just hang".
 *
 * A timeout is meant to catch a stalled transfer, not to cap total duration, so
 * scale it by the declared size at a pessimistic rate and clamp it:
 *   timeout = clamp(declared / MIN_BYTES_PER_SEC, FLOOR, CEIL)
 * With an unknown size the ceiling applies (the rate watch below still catches
 * a truly stalled socket).
 */
const DOWNLOAD_MIN_BYTES_PER_SEC = 24 * 1024
const DOWNLOAD_TIMEOUT_FLOOR_MS = 60_000
// Generous: measured throughput to arXiv's SIN edge swings 13–75 KB/s, and a
// 25 MB paper at the low end is ~32 min. A genuinely dead socket is caught by
// the stall watchdog long before this, so the ceiling only bounds worst cases.
const DOWNLOAD_TIMEOUT_CEIL_MS = 40 * 60_000

/**
 * How long a transfer may go without receiving a single byte before it counts
 * as stalled. This is the honest liveness signal for a slow-but-moving link:
 * a 20 KB/s transfer keeps resetting it, a dead socket does not.
 */
const DOWNLOAD_STALL_MS = 90_000

/**
 * Timeout for a transfer of `declared` bytes (0 = unknown).
 * @param declared - expected body size from `content-length`, or 0.
 */
export function downloadTimeoutMs(declared: number): number {
  if (!Number.isFinite(declared) || declared <= 0) return DOWNLOAD_TIMEOUT_CEIL_MS
  const needed = (declared / DOWNLOAD_MIN_BYTES_PER_SEC) * 1000
  return Math.round(Math.min(DOWNLOAD_TIMEOUT_CEIL_MS, Math.max(DOWNLOAD_TIMEOUT_FLOOR_MS, needed)))
}

/** Hitting this means the transfer is overwritten from scratch, not resumed. */
async function removeIfPresent(target: string): Promise<void> {
  await fs.unlink(target).catch(() => undefined)
}

/**
 * Bytes already staged in the `.part` sidecar (0 when absent).
 *
 * Transfers land in `<name>.pdf.part` and are only renamed onto the real name
 * once they validate, so an interrupted download can neither masquerade as a
 * finished paper nor pollute the library listing — while the bytes already paid
 * for on a 20 KB/s link survive for the next attempt to resume from.
 */
async function partOffsetFor(partPath: string): Promise<number> {
  try {
    const { size } = await fs.stat(partPath)
    return size > 0 ? size : 0
  } catch {
    return 0
  }
}

/** Read the first `n` bytes of a file as latin1 (so binary cannot throw). */
async function readHead(target: string, n: number): Promise<string> {
  try {
    const handle = await fs.open(target, 'r')
    try {
      const buffer = new Uint8Array(n)
      const { bytesRead } = await handle.read(buffer, 0, n, 0)
      return new TextDecoder('latin1').decode(buffer.subarray(0, bytesRead))
    } finally {
      await handle.close()
    }
  } catch {
    return ''
  }
}

/**
 * Write a response body to `target`, appending after `append` bytes.
 *
 * Streams rather than buffering: the old `arrayBuffer()` path held a whole
 * paper in the heap and could only report "downloading…", which is exactly why
 * a slow-but-alive transfer looked indistinguishable from a hung one.
 *
 * Also enforces the two liveness rules the flat timeout used to conflate:
 *  - the socket must keep producing bytes (`DOWNLOAD_STALL_MS` of silence ends
 *    it), and
 *  - the total is capped by the caller's timeout, which is now size-aware.
 *
 * @returns the number of bytes written by THIS call (not counting `append`).
 */
async function streamToFile(
  body: ReadableStream<Uint8Array>,
  target: string,
  options: { append: number; signal?: AbortSignal; limit: number; timeoutMs: number },
): Promise<number> {
  const reader = body.getReader()
  const sink = createWriteStream(target, {
    flags: options.append > 0 ? 'r+' : 'w',
    start: options.append > 0 ? options.append : undefined,
  })
  let written = 0
  let stallTimer: NodeJS.Timeout | undefined
  const watchdog = new AbortController()
  const resetStall = (): void => {
    if (stallTimer !== undefined) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      // Silence for this long on a link that was producing bytes means the
      // connection is gone, not merely slow.
      watchdog.abort(new Error('transfer stalled'))
    }, DOWNLOAD_STALL_MS)
    stallTimer.unref?.()
  }
  // The overall deadline is sized by the caller from the declared body size, so
  // a big paper on a thin link is not killed while it is still moving.
  const deadline = AbortSignal.timeout(options.timeoutMs)
  const onAbort = (): void => { void reader.cancel(new Error('download aborted')).catch(() => undefined) }
  const signals = [watchdog.signal, deadline, options.signal].filter((s): s is AbortSignal => s !== undefined)
  const combined = AbortSignal.any(signals)
  try {
    combined.addEventListener('abort', onAbort, { once: true })
    resetStall()
    for (;;) {
      if (combined.aborted) throw combined.reason instanceof Error ? combined.reason : new Error('download aborted')
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      written += value.byteLength
      if (options.append + written > options.limit) {
        throw new Error('pdf too large')
      }
      resetStall()
      // Honour backpressure: without this a fast producer buffers the whole
      // file in memory again, undoing the point of streaming.
      if (!sink.write(value)) {
        await new Promise<void>((resolve) => { sink.once('drain', resolve) })
      }
    }
    await new Promise<void>((resolve, reject) => {
      sink.end((error?: Error | null) => { error == null ? resolve() : reject(error) })
    })
    return written
  } catch (error) {
    sink.destroy()
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    if (stallTimer !== undefined) clearTimeout(stallTimer)
    combined.removeEventListener('abort', onAbort)
  }
}

// ─── Recommender service ───────────────────────────────────────────────────

/** Progress frames pushed to the client (fine-grained so the wait reads as
 *  a real pipeline, not a black box). */
export type RecommendProgress =
  | { stage: 'translate'; message: string }
  | { stage: 'fetch'; message: string; round: number }
  | { stage: 'screen'; message: string; round: number; completed: number }
  | { stage: 'rank'; message: string; round: number; completed: number }
  | { stage: 'supplement'; message: string; round: number }
  | { stage: 'finalize'; message: string }

/** A ranked candidate (paper record + score + reason). */
export interface RankedRecord extends PaperRecord {
  score: number
  reason: string
  /** Three-level fit verdict (`high` / `medium` / `low`). */
  verdict?: 'high' | 'medium' | 'low'
  /** Plain-language Chinese overview of the paper itself. */
  summary?: string
  /**
   * True when the model produced no usable row for this candidate (an empty or
   * mangled batch). Such a record carries score 0 and must never be presented
   * as a recommendation.
   */
  unscored?: boolean
}

/** One parsed scoring row for a single candidate. */
export interface RankRow {
  i: number
  score: number
  reason: string
  verdict?: 'high' | 'medium' | 'low'
  /** Absent when the model did not provide an overview (kept out of the object). */
  summary?: string
}

/** Accept only the three fit-verdict ids; anything else is dropped. */
function asVerdict(value: unknown): 'high' | 'medium' | 'low' | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim().toLowerCase()
  if (raw === 'high' || raw === 'medium' || raw === 'low') return raw
  return undefined
}

/**
 * Escape raw control characters that appear INSIDE JSON string literals.
 *
 * JSON forbids a literal newline/tab in a string, but a model writing a long
 * Chinese overview or a multi-line fit note emits them anyway — and one such
 * character makes the whole array (and every object in it) unparseable. The
 * scanner only rewrites characters while inside a string, so the structure
 * outside strings is untouched.
 */
export function sanitizeJsonLiterals(raw: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (const ch of raw) {
    if (inString) {
      if (escaped) { escaped = false; out += ch; continue }
      if (ch === '\\') { escaped = true; out += ch; continue }
      if (ch === '"') { inString = false; out += ch; continue }
      if (ch === '\n') { out += '\\n'; continue }
      if (ch === '\r') { out += '\\r'; continue }
      if (ch === '\t') { out += '\\t'; continue }
      out += ch
      continue
    }
    if (ch === '"') inString = true
    out += ch
  }
  return out
}

/**
 * Explain an empty result by its REAL cause.
 *
 * A single message ("模型没有返回任何可用评分") used to be thrown for every empty
 * outcome — including a pool of zero, where no model call ever happened. Users
 * read it as a model failure and pressed 重新生成 forever, which cannot possibly
 * help. The cause decides the fix, so the cause is what the message names.
 */
export function describeEmptyRound(input: {
  /** Candidates the first pass pulled out of the sources. */
  pooled: number
  /**
   * What the sources returned BEFORE the seen-list filter. `fetched > 0` with
   * `pooled === 0` means the run had candidates and threw them all away because
   * the user has already seen them — a very different fix (reset the recall)
   * from “nothing matched”.
   */
  fetched: number
  /** Candidates that reached the paid abstract-ranking pass. */
  enteredRank: number
  /** Candidates the model produced no parseable row for. */
  unscored: number
  phrases: readonly string[]
  windowDays: number
  failedSources: readonly string[]
}): string {
  const phraseText = input.phrases.length > 0 ? `当前检索词：${input.phrases.join(' / ')}。` : ''
  if (input.pooled === 0) {
    if (input.fetched > 0) {
      return `数据源返回的 ${input.fetched} 篇候选都已经看过了（「换一批」会跳过已看过的论文），所以这一批没有新内容。可以点「重置已见记录」后再搜，或换一组英文检索词。`
    }
    const why = input.failedSources.length > 0
      ? `数据源 ${input.failedSources.join(' / ')} 没有返回任何结果（通常是网络或代理问题）`
      : input.windowDays > 0
        ? `在「近 ${input.windowDays} 天」时间窗内没有检索到候选`
        : '没有检索到任何候选'
    return `${why}。${phraseText}可以放宽「时间窗」、改用更具体的英文检索词，或检查网络后重试。`
  }
  if (input.enteredRank === 0) {
    return `候选池有 ${input.pooled} 篇，但标题初筛没有挑出相关论文。${phraseText}建议改用更具体的英文检索词，或把「时间窗」放宽后重试。`
  }
  if (input.unscored > 0) {
    return `模型对 ${input.unscored} 篇候选都未返回可解析的评分（网关可能返回了空响应），请点「重新生成」重试`
  }
  return '模型没有返回任何可用评分，请点「重新生成」重试'
}

/**
 * Pluggable article recommender. `recommend()` only fetches + ranks (the user
 * picks what to download); `downloadPicks()` saves chosen papers into tmp/.
 */
export class RecommendService {
  private readonly sources: Record<string, PaperSource> = {
    arxiv: { id: 'arxiv', label: 'arXiv', fetchCandidates: fetchArxivCandidates },
    'hf-daily': { id: 'hf-daily', label: 'Hugging Face Daily', fetchCandidates: fetchHfDailyCandidates },
    // Citation-aware source, optional key (see semantic-scholar.ts).
    'semantic-scholar': { id: 'semantic-scholar', label: 'Semantic Scholar', fetchCandidates: fetchSemanticScholarCandidates },
  }

  constructor(
    private readonly gate: WorkspaceGate,
    private readonly llm: LlmService,
    private readonly storageDir?: string,
  ) {}

  /** Directory the per-workspace recall records live in (test-injectable). */
  private recallDir(): string {
    return this.storageDir ?? defaultReaderStorageDir()
  }

  /** Per-workspace recall path (<storageDir>/recommend/<hash>.json). */
  private recallPath(canonicalCwd: string): string {
    const hash = createHash('sha1').update(canonicalCwd).digest('hex').slice(0, 12)
    return path.join(this.recallDir(), `recommend-${hash}.json`)
  }

  private async loadRecall(canonicalCwd: string): Promise<RecallFile> {
    try {
      const raw = await fs.readFile(this.recallPath(canonicalCwd), 'utf8')
      const parsed = JSON.parse(raw) as RecallFile
      return { visitedIds: Array.isArray(parsed.visitedIds) ? parsed.visitedIds : [] }
    } catch {
      return { visitedIds: [] }
    }
  }

  /**
   * Per-workspace recall generation, bumped by `resetRecall`.
   *
   * A run reads the seen-list once, at its start; without a generation a reset
   * performed *while that run is still going* would be undone when the run
   * merged its (now stale) snapshot back into the file.
   */
  private readonly recallGeneration = new Map<string, number>()

  private recallGen(canonicalCwd: string): number {
    return this.recallGeneration.get(canonicalCwd) ?? 0
  }

  /** Overwrite the recall file, capped (no merge) — used by a reset. */
  private async writeRecall(canonicalCwd: string, recall: RecallFile): Promise<void> {
    const file = this.recallPath(canonicalCwd)
    try {
      await fs.mkdir(path.dirname(file), { recursive: true })
      const capped: RecallFile = { visitedIds: recall.visitedIds.slice(-MAX_RECALL_IDS) }
      await fs.writeFile(file, JSON.stringify(capped), 'utf8')
    } catch {
      // best-effort
    }
  }

  /**
   * Persist one run's seen-list.
   *
   * Two runs for the same workspace are a supported (and visible) mode, and each
   * holds the snapshot it read at its own start — so a plain overwrite let the
   * later writer erase every id the earlier one had just added, making “another
   * batch” re-surface papers the user had already been shown. The fix is to merge
   * with what is on disk, EXCEPT when a reset happened after this run started:
   * then the run's snapshot is obsolete and the reset must win.
   */
  private async saveRecall(canonicalCwd: string, recall: RecallFile, generation: number): Promise<void> {
    if (generation !== this.recallGen(canonicalCwd)) {
      await this.writeRecall(canonicalCwd, recall)
      return
    }
    const onDisk = await this.loadRecall(canonicalCwd)
    await this.writeRecall(canonicalCwd, {
      visitedIds: [...new Set([...onDisk.visitedIds, ...recall.visitedIds])],
    })
  }

  /** Clear the per-workspace recall so previously seen papers can reappear. */
  async resetRecall(cwd: string): Promise<void> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return
    // Bump first: a run already in flight read the old generation and must not
    // merge its stale seen-list back over this reset.
    this.recallGeneration.set(verdict.canonical, this.recallGen(verdict.canonical) + 1)
    await this.writeRecall(verdict.canonical, { visitedIds: [] })
  }

  /**
   * Pull English search phrases out of a translation reply.
   *
   * Some models ignore the instruction and chat back in Chinese
   * ("我理解你的需求…") instead of translating. Feeding that prose to arXiv as a
   * search phrase yields zero hits, so only keep segments that actually look
   * like English search phrases: ASCII-only, no sentence punctuation.
   */
  private static extractEnglishPhrases(raw: string): string[] {
    return raw
      .split(/[,，;；\n]/)
      .map((s) => s.trim().replace(/^[-\d.、)\s"'“”]+/, '').replace(/["'“”。]+$/, '').trim())
      .filter((s) => s !== '' && s.length <= 80 && /^[\x20-\x7E]+$/.test(s) && /[a-zA-Z]{3}/.test(s))
      .slice(0, 4)
  }

  /**
   * Last-resort English phrases for a Chinese need, used when the selected
   * model will not translate. Not a translator — just a term map for the
   * vocabulary this reader is actually used for, so a "找文章" run still
   * returns something instead of hard-failing on a chatty model.
   */
  private static fallbackPhrases(need: string): string[] {
    const KNOWN: Array<[RegExp, string]> = [
      [/触觉|力触|触感/, 'tactile sensing'],
      [/仿真|模拟/, 'tactile simulation'],
      [/多模态|跨模态/, 'multimodal fusion'],
      [/综述|回顾|survey/i, 'survey'],
      [/世界模型/, 'world model'],
      [/表征|表示学习/, 'representation learning'],
      [/视触|视觉.*触觉|触觉.*视觉/, 'visuotactile'],
      [/抓取|操作/, 'dexterous manipulation'],
      [/传感器|皮肤|电子皮肤/, 'tactile sensor'],
    ]
    const hits = KNOWN.filter(([re]) => re.test(need)).map(([, phrase]) => phrase)
    // Multi-word combos read better to arXiv than the bare terms.
    const combos: string[] = []
    if (hits.includes('tactile sensing') && hits.includes('tactile simulation')) combos.push('tactile simulation')
    if (hits.includes('tactile sensing') && hits.includes('multimodal fusion')) combos.push('tactile multimodal fusion')
    if (hits.includes('visuotactile')) combos.push('visuotactile representation learning')
    return [...new Set([...combos, ...hits])].slice(0, 4)
  }

  /** Translate the user's need into precise English arXiv phrases. */
  private async translateQuery(need: string, provider: string, model: string, signal?: AbortSignal, reasoningEffort?: string): Promise<string[]> {
    const system = [
      '你是学术文献检索助手，擅长把科研需求翻译成精确的 arXiv 检索短语。',
      '把用户用中文（或其它语言）描述的研究需求，转成 2-3 个英文检索短语。',
      '要求：每个短语必须精准抓住需求的核心子主题（如 “tactile representation learning”“tactile sensing representation”“embodied tactile perception”）；宁可具体、不可宽泛（不要只用 “tactile”“manipulation”“robot” 这类大词）；短语之间用逗号分隔。',
      '不要编号、不要解释、不要引号。',
      '如果需求里包含“综述 / review / survey / 回顾 / 研究进展”这类**文献类型**词，请单独输出一个短语 "survey"（系统会把它当作标题类型过滤，而不是当作一个主题词与其它短语并列）；其余短语只写主题，且**彼此要覆盖不同的子主题**，不要输出意思重复的短语（例如不要同时给 "tactile simulation" 和 "tactile sensing"）。',
    ].join('\n')
    // Second attempt is blunter: some models treat the conversational framing
    // above as an invitation to chat instead of translate.
    const strictSystem = 'Translate the user\'s research need into 2-3 English arXiv search phrases. Reply with ONLY the phrases, comma-separated. No numbering, no quotes, no explanation, no greeting.'
    const attempts = [
      { system, user: need },
      { system: strictSystem, user: `research need: ${need}\nEnglish search phrases:` },
    ]
    for (const attempt of attempts) {
      const raw = await this.llm.completeText({
        provider,
        model,
        system: attempt.system,
        user: attempt.user,
        maxTokens: 200,
        signal,
        ...(reasoningEffort !== undefined && reasoningEffort !== '' ? { reasoningEffort } : {}),
      })
      const phrases = RecommendService.extractEnglishPhrases(raw)
      if (phrases.length > 0) return phrases
    }
    // Neither attempt produced English: fall back to the term map before
    // giving up, so a chatty model degrades instead of blocking the search.
    const fallback = RecommendService.fallbackPhrases(need)
    if (fallback.length > 0) return fallback
    throw new Error('模型未按要求输出英文检索短语')
  }

  /**
   * Step 2 of the funnel: let the model read **titles only** and throw away
   * what is plainly off-topic.
   *
   * Measured on a live 500-candidate pool: 5 batches of 100 read cost
   * ~15k prompt tokens and ~700 completion tokens total, and the picks were
   * overwhelmingly on target (`Compact Visuotactile World Models`, `FeelWorld`,
   * `ViTacWorld`, `TacForeSight`, …) — roughly 10x cheaper per candidate than
   * reading abstracts.
   *
   * The model is asked to rank within its batch and to keep at most
   * `perBatch` entries, which bounds the total deterministically. A local
   * safety net (`rareTitleWords`) then re-adds up to `netQuota` candidates
   * whose titles carry a pool-rare term, because the screen does miss papers
   * with unusual wording.
   *
   * Returns the survivors in pool (relevance) order — model picks first, then
   * the net — so the caller can truncate to its own budget without losing the
   * model's judgement.
   */
  private async screenTitles(
    need: string,
    candidates: readonly PaperRecord[],
    provider: string,
    model: string,
    opts: {
      budget: number
      netQuota: number
      phrases: readonly string[]
      signal?: AbortSignal
      reasoningEffort?: string
      onProgress?: (frame: RecommendProgress) => void
    },
  ): Promise<{ survivors: PaperRecord[]; picked: number; netted: number }> {
    const budget = Math.max(1, opts.budget)
    const netQuota = Math.min(Math.max(0, opts.netQuota), Math.max(0, budget - 1))
    const batches: PaperRecord[][] = []
    for (let base = 0; base < candidates.length; base += TITLE_BATCH) {
      batches.push(candidates.slice(base, base + TITLE_BATCH))
    }
    // Reserve the net's seats, then split what is left across the batches.
    const modelSeats = Math.max(1, budget - netQuota)
    const perBatch = Math.max(3, Math.min(40, Math.ceil(modelSeats / Math.max(1, batches.length))))

    const system = [
      '你是文献初筛助手。用户有一个研究方向，下面是一批候选论文的**标题**（只有标题，没有摘要）。',
      `请挑出**最可能属于该方向**的至多 ${perBatch} 条，并按相关度从高到低排列。`,
      '宁可覆盖不同的子方向，也不要漏掉换了措辞的相关工作（例如把 "visuotactile" 说成 "vision-based tactile"）；',
      '但把只是泛泛沾边（同属机器人/学习，却和用户强调的子主题无关）的排除掉。',
      '只输出一个 JSON 数组，元素是标题的序号（从 0 开始），不要输出任何解释或标题原文。',
    ].join('\n')

    const pickedIndex = new Set<number>()
    // Batches are independent, so run them concurrently — serially this was
    // ~11 model round trips of pure waiting on a 1000-title pool.
    let done = 0
    await mapPool(batches, MODEL_CONCURRENCY, async (batch, index) => {
      const base = index * TITLE_BATCH
      const list = batch.map((record, i) => `${i}. [${record.published}] ${record.title}`).join('\n')
      const user = `研究方向：${need}\n\n候选标题：\n${list}`
      let indices: number[] = []
      try {
        const raw = await this.llm.completeText({
          provider,
          model,
          system,
          user,
          maxTokens: Math.min(1500, 120 + perBatch * 12),
          signal: opts.signal,
          ...(opts.reasoningEffort !== undefined && opts.reasoningEffort !== '' ? { reasoningEffort: opts.reasoningEffort } : {}),
        })
        indices = parseTitlePicks(raw, batch.length).slice(0, perBatch)
      } catch (error) {
        // A dead batch must not kill the funnel: the net still covers this
        // range, and the other batches may answer fine.
        opts.onProgress?.({
          stage: 'screen',
          message: `标题初筛第 ${index + 1}/${batches.length} 批失败（${error instanceof Error ? error.message : String(error)}），该批交给本地保底`,
          round: 1,
          completed: done,
        })
      }
      for (const i of indices) pickedIndex.add(base + i)
      done += 1
      opts.onProgress?.({
        stage: 'screen',
        message: `标题初筛 ${done}/${batches.length} 批完成：本批选中 ${indices.length} 篇（累计 ${pickedIndex.size}）`,
        round: 1,
        completed: done,
      })
    })

    const picked = candidates.filter((_, i) => pickedIndex.has(i)).slice(0, modelSeats)
    // Local safety net over what the model skipped.
    const rare = rareTitleTerms(candidates, opts.phrases.flatMap((phrase) => arxivPhraseWords(phrase)))
    const verbatim = opts.phrases.map((phrase) => phrase.trim().toLowerCase()).filter((phrase) => phrase.includes(' '))
    const netted = candidates
      .filter((record, i) => !pickedIndex.has(i) && (() => {
        const title = record.title.toLowerCase()
        if (verbatim.some((phrase) => title.includes(phrase))) return true
        for (const term of rare) if (title.includes(term)) return true
        return false
      })())
      .slice(0, netQuota)

    return { survivors: [...picked, ...netted], picked: picked.length, netted: netted.length }
  }

  /**
   * Score + order candidates with a reason (returns all, model-scored), in
   * chunks so the model's attention is not diluted across a long list.
   *
   * A single call over 40+ candidates makes the model skim the tail and hand
   * out sloppy scores (the "0-scored irrelevant" tail noise). Splitting into
   * ≤CHUNK_SIZE batches, each scored by its own call with the same rubric and
   * a stable 0-100 scale, keeps every item squarely in the model's window —
   * batch scores are directly mergeable for the final ordering.
   */
  private async rank(
    need: string,
    candidates: PaperRecord[],
    provider: string,
    model: string,
    opts: { bias?: 'recent' | 'balanced' | 'classic'; exclude?: string[]; rich?: boolean; signal?: AbortSignal; reasoningEffort?: string; typeFilter?: boolean; seedTitles?: readonly string[] },
  ): Promise<RankedRecord[]> {
    if (candidates.length === 0) return []
    const chunks: Array<{ base: number; items: PaperRecord[] }> = []
    for (let base = 0; base < candidates.length; base += RANK_CHUNK) {
      chunks.push({ base, items: candidates.slice(base, base + RANK_CHUNK) })
    }
    // Chunks are independent, so run them concurrently: the abstract pass
    // generates ~2.3k tokens per 20 candidates, and serialising six of those is
    // what made a 1000-paper run take eight minutes.
    const scored = await mapPool(chunks, MODEL_CONCURRENCY, (chunk) =>
      this.scoreChunk(need, chunk.items, chunk.base, provider, model, opts))
    return scored.flat().sort((a, b) => b.score - a.score)
  }

  /** Score one chunk of ≤RANK_CHUNK candidates against the need, in one call. */
  private async scoreChunk(
    need: string,
    candidates: PaperRecord[],
    base: number,
    provider: string,
    model: string,
    opts: { bias?: 'recent' | 'balanced' | 'classic'; exclude?: string[]; rich?: boolean; signal?: AbortSignal; reasoningEffort?: string; typeFilter?: boolean; seedTitles?: readonly string[] },
  ): Promise<RankedRecord[]> {
    const biasLine = {
      recent: '时间偏好：用户想找“较新”的工作，最近几年（尤其近一年）的论文适当加分；但真正权威的奠基/综述类也不因年代略早而一刀切扣分。',
      classic: '时间偏好：用户想找“经典 / 高影响”工作，综述、奠基性、被广泛引用的论文应获得明显更高的分；年代不是减分项。',
      balanced: '时间偏好：新旧均衡，不因年代加分或扣分，只看实质契合与价值。',
    }[opts.bias ?? 'balanced']
    const excludeLine = (opts.exclude ?? []).filter((word) => word.trim() !== '').length > 0
      ? `排除词（明显不符合用户意愿的主题，命中任一即压低分数甚至打 0-10 分）：${(opts.exclude ?? []).filter((word) => word.trim() !== '').join(' / ')}`
      : ''
    const rich = opts.rich === true
    /** Reference work the user already read (recall seeds), for the prompt. */
    const seedTitles = (opts.seedTitles ?? []).filter((title) => title.trim() !== '')
    const schemaLine = rich
      ? '{"i": <候选序号>, "score": <0-100 整数契合度>, "verdict": "high|medium|low", "reason": "<上面那段落中文要点>", "summary": "<中文简介>"}'
      : '{"i": <候选序号，从0开始>, "score": <0-100 整数契合度>, "verdict": "high|medium|low", "reason": "<为什么（不）符合用户需求，40-80字>", "summary": "<中文简介，60-110字>"}'
    const system = [
      rich
        ? '你是学术论文精评助手。用户从一个具体参考文献标题出发找同类论文，目标高度明确，下面是一批与标题相关的候选。'
        : '你是学术论文选文助手。用户描述了一个研究需求（含明确侧重点），下面是一批候选论文。',
      rich
        ? '逐篇给出契合度、一段多维度中文评价（背景/动机/方法/结果/与目标关系），以及一篇能让用户不打开 PDF 就明白“这篇讲了什么”的中文简介。'
        : '严格评估每篇与用户需求的契合度，重点关注用户强调的核心子主题（如“触觉信号的表征 / representation learning”，而非泛泛的抓取操作）。',
      biasLine,
      ...(excludeLine !== '' ? [excludeLine] : []),
      ...(opts.typeFilter === true
        ? ['用户这次要的是**综述 / Review 类文献**：主题沾边但不是综述的单篇方法/系统/基准论文，score 不得高于 40、verdict 至多 medium，并在 reason 里直接说明“它不是综述”。真正的综述/回顾给高分。']
        : []),
      ...(seedTitles.length > 0
        ? [`用户已经在读/读完这些同方向论文，把它们当作「参考工作」：优先推荐与它们互补、延伸或对比的工作，而不是它们的重复；同一篇不要重复推荐。这些标题来自用户库内的文件名，可能不完整或缺少标点，按语义理解即可。参考工作：${seedTitles.map((title) => `《${title}》`).join('；')}`]
        : []),
      '输出一个 JSON 数组，每元素对应一篇候选：',
      schemaLine,
      'verdict 三档：high = 正好命中用户强调的子主题；medium = 同领域但侧重点不同；low = 只是泛泛沾边（此时 score 必须低于 30，它会被过滤掉）。',
      'summary 是这篇论文本身的中文简介：做什么问题、用了什么方法、得到什么结论，客观陈述，不复述标题、不写评价、不写“本文提出了一种…”这类套话开头。',
      ...(rich
        ? [
            'reason 请逐维度展开一段中文要点（80-150字，用分号或短句分层）：背景（为何做）；动机/问题（核心痛点）；方法思路（怎么解决，1-2句）；结果/进展（关键数据或结论）；与目标的关系（和用户要找的这篇是否同一/接近，价值如何）。',
            '标记为“【目标论文】”的候选就是用户引用里的那一篇：只要标题/摘要对得上，直接给 95 分以上，verdict 给 high，reason 明确指出它就是目标并概括其贡献。',
            '只输出 JSON 数组，reason 与 summary 都写完整，不要截断。',
          ]
        : [
            'reason 必须点出具体的符合点或不符点（例如“做的是仿真到真机的触觉迁移，正对你要的仿真；但不涉及力触数据生成”），禁止“与需求相关”“值得一读”这类空话。',
            '宁缺毋滥：明显不对口但泛泛沾边的给低分 + verdict 给 low；为所有候选打分，不要遗漏，只输出 JSON 数组。',
          ]),
    ].join('\n')
    // Every batch is numbered from 0. The old code numbered from the batch's
    // absolute offset (`base + i`) and matched on that, but models renumber the
    // list from 0 regardless — so ONLY the first batch ever matched and every
    // later batch parsed to nothing (previously masked by the invented-score
    // fallback). Measured against the live gateway: the same 20 candidates come
    // back as i=0..19 whether the prompt says 0..19 or 20..39.
    const list = candidates.map((c, i) => {
      const prefix = c.isTarget === true ? '【目标论文】' : ''
      return `${i}. ${prefix}[${c.published}] ${c.title}\n   作者: ${c.authors.slice(0, 160)}\n   摘要: ${c.abstract.slice(0, rich ? 520 : 420)}`
    }).join('\n\n')
    const user = `用户需求：${need}\n\n候选论文：\n${list}`
    const call = async (): Promise<string> => this.llm.completeText({
      provider,
      model,
      system,
      user,
      // A richer per-candidate reply (verdict + fit note + overview) needs real
      // output room: the old 90 tokens/candidate budget truncated the tail of
      // every batch, which is exactly where the summary lives.
      maxTokens: rich ? Math.min(9000, 600 + candidates.length * 340) : Math.min(8000, 400 + candidates.length * 300),
      signal: opts.signal,
      ...(opts.reasoningEffort !== undefined && opts.reasoningEffort !== '' ? { reasoningEffort: opts.reasoningEffort } : {}),
    })
    let parsed = this.parseRank(await call(), rich ? 500 : 220, 400)
    if (parsed.length === 0 && opts.signal?.aborted !== true) {
      // A batch that parses to nothing is almost always a gateway empty reply
      // or a reply the model mangled. Retry the batch once with the identical
      // prompt before giving up on these candidates — far cheaper than showing
      // the user a page of unexplained papers.
      parsed = this.parseRank(await call(), rich ? 500 : 220, 400)
    }
    // Which numbering did this reply use? The prompt numbers the batch 0..n-1
    // and models almost always answer in kind, but one that echoes a caller-side
    // absolute offset must still be understood. Decide ONCE per batch so a
    // half-matching reply can never cross-assign rows to the wrong candidates.
    const count = candidates.length
    const hasRelative = parsed.some((item) => item.i >= 0 && item.i < count)
    const hasAbsolute = parsed.some((item) => item.i >= base && item.i < base + count)
    const usesAbsolute = !hasRelative && hasAbsolute
    return candidates.map((record, i) => {
      const entry = parsed.find((item) => item.i === (usesAbsolute ? base + i : i))
      if (entry === undefined) {
        // Deliberately NOT scored. The old code invented `50 - i` here, which
        // both outranked honest model scores and carried no explanation — the
        // "12 papers with a number and no reason" bug. An unscored candidate
        // now scores 0 (dropped by the ≤30 gate) and is counted separately, so
        // a failed batch degrades into a visible, honest warning instead of
        // fake recommendations.
        return { ...record, score: 0, reason: '', unscored: true }
      }
      // The exact anchored paper is never low-scored away.
      const finalScore = rich && record.isTarget === true ? Math.max(entry.score, 95) : entry.score
      return {
        ...record,
        score: finalScore,
        reason: entry.reason,
        ...(entry.verdict !== undefined ? { verdict: entry.verdict } : {}),
        ...(entry.summary !== undefined && entry.summary !== '' ? { summary: entry.summary } : {}),
      }
    })
  }

  /**
   * Extract + validate scores from a rank reply.
   *
   * Models routinely ignore the "emit a JSON array" instruction and answer with
   * one bare JSON object per line (`{"i":0,...}\n{"i":1,...}`) — or a single
   * object when they only feel like scoring the best candidate. A strict
   * array-only parser returns [] for all of those shapes, which silently
   * discards every real score (the "no candidates" bug). So: try the array
   * first, then fall back to scanning individual brace-balanced objects.
   */
  private parseRank(raw: string, reasonLimit = 80, summaryLimit = 400): RankRow[] {
    // Models writing longer Chinese prose (the overview + fit note) sometimes
    // emit a literal newline or tab INSIDE a JSON string. That is illegal JSON:
    // it made every object in the array unparseable, which the old code then
    // "recovered" from by inventing scores. Escape those control characters
    // first — the only thing lost is a line break inside a sentence.
    const json = sanitizeJsonLiterals(raw)
    const normalize = (items: readonly unknown[]): RankRow[] =>
      items
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((item) => {
          const field = (value: unknown, limit: number): string =>
            typeof value === 'string' ? value.trim().slice(0, limit) : ''
          // `detail` / `fit` let a model that volunteers the richer shape be
          // read too; the legacy single `reason` field always still works.
          const verdict = asVerdict(item.verdict)
          const summary = field(item.summary, summaryLimit) || field(item.overview, summaryLimit) || field(item.intro, summaryLimit)
          return {
            i: typeof item.i === 'number' ? item.i : -1,
            score: typeof item.score === 'number' ? Math.max(0, Math.min(100, item.score)) : 0,
            reason: field(item.reason, reasonLimit) || field(item.detail, reasonLimit) || field(item.fit, reasonLimit),
            ...(verdict !== undefined ? { verdict } : {}),
            ...(summary !== '' ? { summary } : {}),
          }
        })
        .filter((item) => item.i >= 0)

    // Preferred shape: a real JSON array (possibly fenced or prefixed by prose).
    const start = json.indexOf('[')
    const end = json.lastIndexOf(']')
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(json.slice(start, end + 1)) as unknown
        if (Array.isArray(parsed)) {
          const rows = normalize(parsed)
          if (rows.length > 0) return rows
        }
      } catch {
        // Fall through to the per-object scan below.
      }
    }

    // Fallback: brace-balanced scan, so line-delimited or prose-wrapped
    // objects still yield their scores. Depth counting skips over string
    // literals, so a "reason" containing braces cannot desync the scan.
    const objs: unknown[] = []
    let depth = 0
    let startIdx = -1
    let inString = false
    let escaped = false
    for (let k = 0; k < json.length; k += 1) {
      const ch = json[k]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === '{') { if (depth === 0) startIdx = k; depth += 1; continue }
      if (ch === '}' && depth > 0) {
        depth -= 1
        if (depth === 0 && startIdx >= 0) {
          // Slice from `json`, NOT `raw`: the scan above walks the SANITIZED
          // text, which is longer whenever a control character was escaped
          // inside a string. Slicing `raw` with those indices shifted every
          // object after the first escaped character, so the whole reply parsed
          // to nothing and its candidates came back `unscored`.
          try { objs.push(JSON.parse(json.slice(startIdx, k + 1)) as unknown) } catch { /* skip malformed */ }
          startIdx = -1
        }
      }
    }
    return normalize(objs)
  }

  /**
   * Apply the agreed quality gate: keep only candidates scored strictly above
   * the threshold (the reader's evaluation standard: ≤30 is dropped; precise
   * mode is stricter at ≤50 so broad "touches the topic" filler does not
   * crowd out the anchor paper). Returns kept + how many were filtered, so the
   * UI can say why the list is short instead of showing off-topic 0-score
   * noise.
   */
  private applyScoreFilter(
    ranked: readonly RankedRecord[],
    minScore = MIN_KEEP_SCORE,
  ): { kept: RankedRecord[]; dropped: number } {
    const kept = ranked.filter((record) => record.score > minScore)
    return { kept, dropped: ranked.length - kept.length }
  }

  /** How deep the “already in the library” scan descends from library/. */
  private static readonly LIBRARY_SCAN_DEPTH = 4

  /**
   * The PDFs already in this workspace's library, as name fingerprints.
   *
   * Best-effort and shallow: the badge is a convenience, so an unreadable
   * subdirectory (or a huge archive tree) must never slow a search down or fail
   * it. Dot-directories — including the library's own `.trash` — are skipped.
   */
  private async libraryPapers(libDir: string): Promise<LibraryPaper[]> {
    const out: LibraryPaper[] = []
    const visit = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (depth > RecommendService.LIBRARY_SCAN_DEPTH) return
      let entries: Dirent[]
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
        if (entry.isDirectory()) {
          await visit(path.join(dir, entry.name), childRel, depth + 1)
          continue
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.pdf')) continue
        out.push({ rel: childRel, title: entry.name.slice(0, -'.pdf'.length) })
      }
    }
    await visit(libDir, '', 0)
    return out
  }

  /** Download one picked paper into library/tmp/ (skip if already present). */
  private async downloadPick(cwd: string, pick: RecommendPick, signal?: AbortSignal): Promise<RecommendPickResult> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return { id: pick.id, downloadedPath: null, skippedReason: verdict.error.message }
    // The URL comes from the client: without this the host would fetch any
    // address on the picker's behalf (an open proxy, including the LAN).
    if (!isAllowedPdfUrl(pick.pdfUrl)) {
      return { id: pick.id, downloadedPath: null, skippedReason: '不支持的下载来源' }
    }
    const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME)
    const tmpDir = path.join(libDir, 'tmp')
    const fileName = paperFileName(pick.title, pick.id)
    const target = path.join(tmpDir, fileName)
    const rel = `tmp/${fileName}`
    // Containment is checked against tmp/ (not the wider library/): `paperFileName`
    // already sanitizes the id, and this is the belt to that suspenders.
    if (!isPathInside(tmpDir, target)) return { id: pick.id, downloadedPath: null, skippedReason: 'path escapes library' }
    await fs.mkdir(tmpDir, { recursive: true })
    try {
      const existing = await fs.stat(target)
      // Already on disk — but verify it, do not trust the name. Three papers
      // here were once written truncated and stayed unopenable forever, because
      // mere existence was treated as "downloaded"; a reader who re-ran the
      // download for one of them got it silently skipped again.
      if (await fileEndsLikeCompletePdf(target, existing.size)) {
        return { id: pick.id, downloadedPath: rel, skippedReason: null }
      }
    } catch {
      // not present — download from zero
    }
    // A file that exists but is not complete may be a partial transfer worth
    // resuming (a 25 MB paper at 20 KB/s is ~8 min of work to throw away).
    // Transfers stage into a sidecar and are renamed onto `target` only after
    // they validate. A `.part` left by an interrupted run is worth keeping: on a
    // 25 MB paper at 20 KB/s it holds minutes of work, and the next attempt can
    // resume it with a Range request (arXiv answers 206 + accept-ranges: bytes).
    const partPath = `${target}.part`
    const offset = await partOffsetFor(partPath)
    try {
      // Two independent liveness rules, because the old flat 90 s conflated
      // "stalled" with "big file on a thin link":
      //  - streamToFile cancels after DOWNLOAD_STALL_MS with no bytes arriving;
      //  - this deadline scales with the declared size (unknown → ceiling).
      const response = await fetch(pick.pdfUrl, {
        // Without `accept-ranges` the server ignores this and answers 200 from
        // byte zero, which the branch below detects and starts over from.
        headers: offset > 0 ? { Range: `bytes=${offset}-` } : undefined,
        signal,
      })
      if (response.status !== 200 && response.status !== 206) {
        return { id: pick.id, downloadedPath: null, skippedReason: `下载失败 HTTP ${response.status}` }
      }
      const resuming = offset > 0 && response.status === 206
      // With a range, `content-length` is the remainder — the real total lives
      // in `content-range` (`bytes 100-999/1000`).
      const contentRange = response.headers.get('content-range') ?? ''
      const totalMatch = /\/\s*(\d+)\s*$/.exec(contentRange)
      const remainderLength = Number(response.headers.get('content-length') ?? '0')
      const declaredTotal = resuming
        ? (totalMatch !== null ? Number(totalMatch[1]) : 0)
        : (Number.isFinite(remainderLength) && remainderLength > 0 ? remainderLength : 0)
      if (declaredTotal > MAX_PDF_BYTES) {
        await removeIfPresent(partPath)
        return { id: pick.id, downloadedPath: null, skippedReason: 'PDF 过大，已跳过' }
      }
      if (response.body === null) {
        return { id: pick.id, downloadedPath: null, skippedReason: '下载失败：响应没有正文' }
      }
      // Stream to disk instead of buffering the whole paper in memory: a 25 MB
      // body no longer sits in the heap, and an interrupted transfer leaves a
      // resumable prefix instead of nothing.
      const received = await streamToFile(response.body, partPath, {
        append: resuming ? offset : 0,
        signal,
        limit: MAX_PDF_BYTES,
        timeoutMs: downloadTimeoutMs(declaredTotal),
      })
      const size = resuming ? offset + received : received
      // The header check must look at the start of the *file*, not of this
      // response: a resumed transfer begins mid-PDF.
      const head = await readHead(partPath, 5)
      if (!head.startsWith('%PDF')) {
        await removeIfPresent(partPath)
        return { id: pick.id, downloadedPath: null, skippedReason: '目标不是有效 PDF' }
      }
      // A short body is the failure mode that used to slip through: the server
      // closes mid-transfer and the header check still passes. Compare against
      // the known total when there is one…
      if (declaredTotal > 0 && size !== declaredTotal) {
        // Keep the staged bytes: the next attempt resumes from here.
        return { id: pick.id, downloadedPath: null, skippedReason: `下载不完整（收到 ${size} / 应为 ${declaredTotal} 字节），已保留进度，重试可续传` }
      }
      // …and always require the trailer, which is what PDF.js needs to open it.
      if (!(await fileEndsLikeCompletePdf(partPath, size))) {
        await removeIfPresent(partPath)
        return { id: pick.id, downloadedPath: null, skippedReason: '下载不完整（PDF 缺少尾部结构），请重试' }
      }
      // Only now does the file earn its real name.
      await fs.rename(partPath, target)
      return { id: pick.id, downloadedPath: rel, skippedReason: null }
    } catch (error) {
      return { id: pick.id, downloadedPath: null, skippedReason: describeFetchError(error, pick.pdfUrl) }
    }
  }

  /** Fetch + rank candidates (no downloads). Marks surfaced ids as seen. */
  async recommend(cwd: string, config: RecommendConfig, options: {
    provider: string
    model: string
    /** Thinking intensity for the translate + scoring calls (opaque id). */
    reasoningEffort?: string
    signal?: AbortSignal
    onProgress?: (frame: RecommendProgress) => void
  }): Promise<RecommendRoundResult> {
    const need = config.query.trim()
    const showCount = Math.max(1, Math.min(config.showCount, 30))
    if (need === '') throw new Error('empty query')
    const verdict = await this.gate(cwd)
    if (!verdict.ok) throw new Error(verdict.error.message)

    const recall = await this.loadRecall(verdict.canonical)
    const seen = new Set(recall.visitedIds)
    const recallGeneration = this.recallGen(verdict.canonical)

    // Manual English phrases win; otherwise translate the need.
    let phrases = (config.phrases ?? []).map((p) => p.trim()).filter((p) => p !== '')
    if (phrases.length === 0) {
      if (config.autoTranslate) {
        options.onProgress?.({ stage: 'translate', message: '正在把需求翻译成英文检索短语（每短语一个子主题）…' })
        try {
          phrases = await this.translateQuery(need, options.provider, options.model, options.signal, options.reasoningEffort)
        } catch (error) {
          // Do NOT fall back to the raw need: a Chinese sentence is not an
          // arXiv search phrase and matches almost nothing, so the run would
          // silently end with "no candidates" and no hint as to why. Only an
          // already-ASCII need is a safe fallback; otherwise fail loudly.
          if (!/^[\x20-\x7E]+$/.test(need)) {
            throw new Error(`自动翻译检索词失败（${error instanceof Error ? error.message : String(error)}）；请在配置里手动填写英文检索词后重试`)
          }
          phrases = [need]
        }
      } else {
        phrases = [need]
      }
    }

    /**
     * Seed titles (papers the user has already read) join the RECALL as extra
     * sub-topic queries, but stay out of `phrases`: that list is echoed back as
     * “本次检索词”, and a row of file-name-derived titles would read as noise.
     * They also ride along to the ranker as reference work (see `rankOpts`).
     */
    const seeds = normalizeSeedTitles(config.seedTitles, MAX_SEED_TITLES)
    const recallPhrases = [...phrases, ...seeds]

    const exclude = (config.exclude ?? []).map((word) => word.trim()).filter((word) => word !== '')
    const bias = config.bias ?? 'balanced'
    const mode = config.mode === 'precise' ? 'precise' : 'search'
    const supplementTarget = Math.max(1, config.supplementTarget ?? Math.min(showCount, 12))

    // Precise mode is anchored on an exact citation title: use arXiv only (the
    // HF Daily stream is topical noise for an exact target), a tight budget,
    // no auto-supplement, and a stricter keep-threshold so broad "touches the
    // topic" filler does not crowd out the anchor paper.
    const precise = mode === 'precise'
    const sourcesForMode = precise ? ['arxiv'] : config.sources
    const enabled = sourcesForMode.filter((id) => this.sources[id] !== undefined)
    const preciseBudget = 20
    /**
     * Sources that already failed, keyed by **id** for the skip decision and by
     * **label** for the user-facing report.
     *
     * These used to be one array of labels that the skip filter compared against
     * source *ids* — `'arXiv'.includes('arxiv')` is false, so the skip never
     * fired: a dead source was re-fetched (and re-failed) on every funnel round
     * and every rescue rung, adding its timeout to the wall time each time.
     */
    const failedSourceIds = new Set<string>()
    const failedSources: string[] = []
    const scoredById = new Map<string, RankedRecord>()
    let roundsRun = 0
    let totalScanned = 0
    let pooled = 0
    /** What the sources returned before the seen-list filter (see `describeEmptyRound`). */
    let fetched = 0
    let titlePicked = 0
    /** Candidates the model never produced a usable row for (dead batches). */
    let unscored = 0
    /** How many candidates actually reached the (paid) abstract ranking pass. */
    let enteredRank = 0
    /**
     * Candidates already sent to the ranker — so a candidate that came back
     * `unscored` from one round is not paid for a second time when a rescue
     * rung re-fetches it (it never entered `scoredById`, which is what the old
     * de-dupe relied on, so it used to be scored again).
     */
    const attemptedIds = new Set<string>()

    const typeFilter = wantsPublicationType(phrases)
    const rankOpts = {
      bias,
      exclude,
      rich: precise || config.richReasons === true,
      signal: options.signal,
      ...(typeFilter ? { typeFilter: true } : {}),
      ...(seeds.length > 0 ? { seedTitles: seeds } : {}),
      ...(options.reasoningEffort !== undefined && options.reasoningEffort !== '' ? { reasoningEffort: options.reasoningEffort } : {}),
    }

    /** Fetch one pool across every enabled source (never throws per source). */
    const fetchPool = async (
      level: RecallLevel,
      sortBy: ArxivSort,
      timeWindowDays: number,
      quota: number,
      label: string,
      round: number,
    ): Promise<PaperRecord[]> => {
      const gathered: PaperRecord[] = []
      for (const id of enabled.filter((sourceId) => !failedSourceIds.has(sourceId))) {
        try {
          const records = await this.sources[id]!.fetchCandidates({
            phrases: recallPhrases,
            categories: config.categories,
            timeWindowDays,
            // HF Daily is a stream, not an index: cap its share so it cannot
            // crowd the topic out of the pool (its coarse gate is loose). Every
            // real index (arXiv, Semantic Scholar) gets the full quota.
            maxCandidates: id === 'hf-daily' ? Math.min(quota, HF_POOL_SIZE) : quota,
            level,
            sortBy,
            ...(typeFilter ? { typeFilter: true } : {}),
            ...(precise && config.anchor !== false ? { preciseTitle: need } : {}),
          }, options.signal)
          gathered.push(...records)
          if (records.length > 0) {
            options.onProgress?.({ stage: 'fetch', message: `第 ${round} 步 · ${this.sources[id]!.label}${label}抓到 ${records.length} 篇`, round })
          }
        } catch (error) {
          // A failed source must not kill the run: report *why* (on a migrated
          // machine the usual cause is a proxy the host process cannot see) and
          // let the remaining sources fill the pool. Remembering the ID is what
          // stops every later round from waiting on the same dead source again.
          failedSourceIds.add(id)
          const sourceLabel = this.sources[id]!.label
          if (!failedSources.includes(sourceLabel)) failedSources.push(sourceLabel)
          options.onProgress?.({ stage: 'fetch', message: `第 ${round} 步 · ${describeFetchError(error, sourceLabel)}`, round })
        }
      }
      return gathered
    }

    /** Drop ids already surfaced ("another batch") and duplicates, keeping order. */
    const dedupe = (records: readonly PaperRecord[]): PaperRecord[] => {
      const out: PaperRecord[] = []
      const ids = new Set<string>()
      for (const record of records) {
        if (seen.has(record.id) || ids.has(record.id)) continue
        ids.add(record.id)
        out.push(record)
      }
      return out
    }

    // ── 第 1 步：大池子。零模型成本，而且是整个漏斗的收益来源 ──────────────
    // 实测：arXiv 相关度排序的**前 1000 条里 97% 标题就含主题词**——排序本身
    // 已经替我们做完了粗筛。旧实现只取前 30，等于把已经排好序的结果扔掉 97%。
    const poolSize = precise
      ? preciseBudget
      : Math.max(MIN_POOL_SIZE, Math.min(config.poolSize ?? DEFAULT_POOL_SIZE, MAX_POOL_SIZE))
    // 时间窗是**硬过滤**（`submittedDate:[…]` AND 进查询），且与相关度排序共存：
    // 实测同一需求 90 天窗把池子从 17077 收到 1492，而对口的头部结果纹丝不动。
    // 它不再只是"额外补一路最新"——那会让面板上的「时间窗」名不副实。
    const windowDays = precise ? 0 : config.timeWindowDays
    const windowLabel = windowDays > 0 ? `·近 ${windowDays} 天` : '·不限时间'
    options.onProgress?.({
      stage: 'fetch',
      message: `第 1 步 · 按相关度拉取至多 ${poolSize} 篇候选（${windowLabel.replace('·', '')}；大池子，不消耗模型额度）…`,
      round: 1,
    })
    let raw = await fetchPool('loose', 'relevance', windowDays, poolSize, `（相关度${windowLabel}）`, 1)
    // 窗口内一篇都没有：放宽到不限时间再试一次，免得用户拿到一个死胡同。
    // 只在**空**的时候放宽——少数几篇也照原样跑，否则「近 7 天」会被悄悄放大成
    // 「不限」，又回到名不副实。
    if (raw.length === 0 && windowDays > 0) {
      options.onProgress?.({
        stage: 'fetch',
        message: `时间窗（近 ${windowDays} 天）内一篇都没有，临时放宽到不限时间重试（想固定该行为请把「时间窗」设为「不限」）…`,
        round: 1,
      })
      raw = await fetchPool('loose', 'relevance', 0, poolSize, '（相关度·不限时间）', 1)
    }
    // One paper to anchor the pool on: Semantic Scholar's citation-graph
    // recommendations are the reason to carry it (keyword recall cannot see
    // “papers like this one”). Best-effort — a failure here must not throw away
    // the pool the other sources already delivered.
    if (!precise && config.similarTo !== undefined && enabled.includes('semantic-scholar')) {
      try {
        const similar = await fetchSemanticScholarSimilar(config.similarTo, RESCUE_POOL_SIZE, options.signal)
        if (similar.length > 0) raw = [...raw, ...similar]
        options.onProgress?.({
          stage: 'fetch',
          message: `第 1 步 · Semantic Scholar 相似推荐补入 ${similar.length} 篇（按引用图谱，不占主题配额）`,
          round: 1,
        })
      } catch (error) {
        const sourceLabel = this.sources['semantic-scholar']!.label
        if (!failedSourceIds.has('semantic-scholar')) {
          failedSourceIds.add('semantic-scholar')
          if (!failedSources.includes(sourceLabel)) failedSources.push(sourceLabel)
        }
        options.onProgress?.({
          stage: 'fetch',
          message: `第 1 步 · 相似推荐失败（${describeFetchError(error, sourceLabel)}）`,
          round: 1,
        })
      }
    }
    fetched = raw.length
    const pool = dedupe(raw)
    pooled = pool.length
    totalScanned += pool.length
    options.onProgress?.({
      stage: 'fetch',
      message: `第 1 步完成 · 去重后候选池 ${pool.length} 篇${windowDays > 0 ? `（仅近 ${windowDays} 天）` : ''}`,
      round: 1,
    })

    // ── 第 2 步：标题初筛（廉价；池子小就走直通）─────────────────────────
    let survivors: PaperRecord[] = []
    if (pool.length > 0) {
      if (precise || pool.length <= RANK_BUDGET) {
        survivors = pool.slice(0, precise ? preciseBudget : RANK_BUDGET)
        options.onProgress?.({
          stage: 'screen',
          message: `第 2 步 · 池子只有 ${pool.length} 篇，跳过标题初筛，直接读摘要精排 ${survivors.length} 篇`,
          round: 1,
          completed: 1,
        })
      } else {
        options.onProgress?.({
          stage: 'screen',
          message: `第 2 步 · 模型只读标题初筛 ${pool.length} 篇（${Math.ceil(pool.length / TITLE_BATCH)} 批，比读摘要省约 10 倍额度）…`,
          round: 1,
          completed: 0,
        })
        const screened = await this.screenTitles(need, pool, options.provider, options.model, {
          budget: RANK_BUDGET,
          netQuota: NET_QUOTA,
          phrases: recallPhrases,
          signal: options.signal,
          ...(options.reasoningEffort !== undefined && options.reasoningEffort !== '' ? { reasoningEffort: options.reasoningEffort } : {}),
          ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
        })
        survivors = screened.survivors
        titlePicked = survivors.length
        options.onProgress?.({
          stage: 'screen',
          message: `第 2 步完成 · 模型选中 ${screened.picked} 篇，本地保底补回 ${screened.netted} 篇，共 ${survivors.length} 篇进入精排`,
          round: 1,
          completed: 1,
        })
      }
    }

    // ── 第 3 步：读标题 + 摘要精排（主力成本，只花在漏斗筛剩的候选上）──────
    if (survivors.length > 0) {
      options.onProgress?.({
        stage: 'rank',
        message: `第 3 步 · AI 读标题+摘要精排 ${survivors.length} 篇（${Math.ceil(survivors.length / RANK_CHUNK)} 批）…`,
        round: 1,
        completed: 0,
      })
      for (const record of await this.rank(need, survivors, options.provider, options.model, rankOpts)) {
        if (record.unscored === true) {
          unscored += 1
          continue
        }
        const existing = scoredById.get(record.id)
        if (existing === undefined || record.score > existing.score) scoredById.set(record.id, record)
      }
      for (const record of survivors) attemptedIds.add(record.id)
      enteredRank += survivors.length
      roundsRun = 1
      const { kept, dropped } = this.applyScoreFilter([...scoredById.values()], precise ? 50 : undefined)
      options.onProgress?.({ stage: 'finalize', message: `第 3 步完成 · ${kept.length} 篇过线（过滤 ${dropped} 篇低分，目标 ${supplementTarget} 篇）` })
    }

    // ── 第 4 步：补漏。只有过线不足时才跑，池子小、跳过标题筛直接精排 ──────
    const rescueLevels = RECALL_LADDER.filter((level) => level !== 'loose')
    const rescueRounds = precise ? 0 : Math.max(0, Math.min(config.maxRounds ?? rescueLevels.length, rescueLevels.length))
    for (let attempt = 0; attempt < rescueRounds; attempt += 1) {
      const before = this.applyScoreFilter([...scoredById.values()], precise ? 50 : undefined)
      if (before.kept.length >= supplementTarget) break
      const level = rescueLevels[Math.min(attempt, rescueLevels.length - 1)]!
      // 时间窗在补漏轮同样是硬过滤（用户设了窗口就该处处生效）；`bias` 在这里
      // 决定窗口**内**怎么排：偏新按提交时间倒序，其余按相关度。
      //
      // 但「综述」是个例外：综述天然是回溯性的，近 90 天里几乎不存在，用用户的
      // 时间窗去补漏等于把这一步废掉（M 节承诺过这一放宽，此前从未实现）。
      const recent = bias === 'recent'
      const rescueWindow = typeFilter ? Math.max(windowDays, SURVEY_RESCUE_WINDOW_DAYS) : windowDays
      options.onProgress?.({
        stage: 'supplement',
        message: `第 4 步 · 过线 ${before.kept.length}/${supplementTarget} 篇，用「${LEVEL_LABEL[level]}」补漏…`,
        round: attempt + 1,
      })
      const rescued = await fetchPool(
        level,
        recent ? 'submittedDate' : 'relevance',
        rescueWindow,
        RESCUE_POOL_SIZE,
        `·${LEVEL_LABEL[level]} `,
        attempt + 1,
      )
      totalScanned += rescued.length
      const fresh = dedupe(rescued).filter((record) => !scoredById.has(record.id))
      if (fresh.length === 0) {
        options.onProgress?.({ stage: 'finalize', message: `「${LEVEL_LABEL[level]}」没有新的候选，停止补漏` })
        continue
      }
      // The rescue pool is already focused, so skip the title screen and rank
      // its head in relevance order — the cheap path is the point of a rescue.
      const toScore = fresh
        .filter((record) => !attemptedIds.has(record.id))
        .slice(0, LEVEL_BUDGET[level])
      options.onProgress?.({ stage: 'rank', message: `补漏 · AI 精排 ${toScore.length} 篇…`, round: attempt + 1, completed: 0 })
      for (const record of await this.rank(need, toScore, options.provider, options.model, rankOpts)) {
        if (record.unscored === true) {
          unscored += 1
          continue
        }
        const existing = scoredById.get(record.id)
        if (existing === undefined || record.score > existing.score) scoredById.set(record.id, record)
      }
      for (const record of toScore) attemptedIds.add(record.id)
      enteredRank += toScore.length
      roundsRun = attempt + 2
      const after = this.applyScoreFilter([...scoredById.values()], precise ? 50 : undefined)
      options.onProgress?.({ stage: 'finalize', message: `补漏完成 · 累计 ${after.kept.length} 篇过线` })
    }

    // Nothing scored at all: say so instead of returning an empty list (which
    // reads as "no papers match") or a list of invented scores. WHICH message
    // depends on why nothing scored — see `describeEmptyRound`.
    if (scoredById.size === 0 && options.signal?.aborted !== true) {
      throw new Error(describeEmptyRound({
        pooled,
        fetched,
        enteredRank,
        unscored,
        phrases,
        windowDays,
        failedSources,
      }))
    }

    // Order by score ACROSS rounds. `rank()` only sorts within its own batch,
    // and `scoredById` merges round 1 and then each rescue rung in arrival order
    // — so without this the final list was “main round descending, then rescue
    // descending”, and a 90-point rescue find could land behind a 31-point main
    // row and be dropped by `showCount` (the client renders the array as-is).
    const ordered = [...scoredById.values()].sort((a, b) => b.score - a.score)
    const { kept, dropped } = this.applyScoreFilter(ordered, precise ? 50 : undefined)
    const ranked = kept.slice(0, RANK_LIMIT)

    // Mark surfaced ids as seen so “another batch” won't repeat them. ONLY the
    // rows actually shown: with showCount=5 the old code retired all 30
    // RANK_LIMIT candidates, silently swallowing 25 papers the user never saw
    // (the next batch could never bring them back).
    const shown = ranked.slice(0, showCount)
    // Only THIS round's shown ids: `saveRecall` merges them with what is on disk,
    // so passing the whole (already-merged) `seen` snapshot back would re-add
    // ids from before a reset that happened while this run was in flight.
    await this.saveRecall(verdict.canonical, { visitedIds: shown.map((record) => record.id) }, recallGeneration)

    // Which of these the workspace already owns: the card says so instead of
    // offering a download the user has already made (and the id-in-filename
    // fingerprint makes it exact for anything filed by the paper-inbox rules).
    const papers = await this.libraryPapers(path.join(verdict.canonical, LIBRARY_DIR_NAME))
    const inLibrary = matchCandidatesToLibrary(shown, papers)

    return {
      query: need,
      phrases,
      scanned: totalScanned,
      droppedLowScore: dropped,
      failedSources,
      rounds: roundsRun,
      ...(pooled > 0 ? { pooled } : {}),
      ...(titlePicked > 0 ? { titlePicked } : {}),
      ...(unscored > 0 ? { unscored } : {}),
      candidates: ranked.slice(0, showCount).map((record) => ({
        id: record.id,
        source: record.source,
        title: record.title,
        authors: record.authors,
        published: record.published,
        url: record.absUrl,
        pdfUrl: record.pdfUrl,
        reason: record.reason,
        score: record.score,
        ...(record.verdict !== undefined ? { verdict: record.verdict } : {}),
        ...(record.summary !== undefined && record.summary !== '' ? { summary: record.summary } : {}),
        // The card can show the original abstract without a second round trip;
        // it is trimmed so a parked session's localStorage stays small.
        ...(record.abstract.trim() !== '' ? { abstract: record.abstract.trim().slice(0, 700) } : {}),
        ...(record.isTarget === true ? { isTarget: true } : {}),
        ...(record.venue !== undefined && record.venue !== '' ? { venue: record.venue } : {}),
        ...(record.citationCount !== undefined ? { citationCount: record.citationCount } : {}),
        ...(inLibrary.has(record.id) ? { inLibrary: inLibrary.get(record.id)! } : {}),
      })),
    }
  }

  /**
   * Download ONE paper into `library/tmp/`.
   *
   * Public because each pick is now its own unit of work: the background
   * download job runs several picks concurrently and reports each outcome the
   * moment it lands, instead of making the user wait for a whole batch.
   */
  async downloadOne(cwd: string, pick: RecommendPick, signal?: AbortSignal): Promise<RecommendPickResult> {
    if (pick.pdfUrl === '' || pick.title === '') {
      return { id: pick.id, downloadedPath: null, skippedReason: 'invalid pick' }
    }
    return await this.downloadPick(cwd, pick, signal)
  }

  /** Download exactly the papers the user picked (sequential; the legacy route). */
  async downloadPicks(cwd: string, picks: readonly RecommendPick[]): Promise<RecommendPickResult[]> {
    const results: RecommendPickResult[] = []
    for (const pick of picks) {
      if (pick === null || pick.pdfUrl === '' || pick.title === '') {
        results.push({ id: pick?.id ?? '?', downloadedPath: null, skippedReason: 'invalid pick' })
        continue
      }
      results.push(await this.downloadPick(cwd, pick))
    }
    return results
  }

  /**
   * Locate the exact paper a precise citation anchors on. Cheap and synchronous-
   * first: a single verbatim arXiv title query, NO LLM spend. Returns a
   * candidate-shaped record (isTarget, plus abstract for the analysis step) or
   * null when arXiv has nothing matching.
   */
  async locate(cwd: string, title: string): Promise<(RecommenderCandidate & { abstract: string }) | null> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok || title.trim() === '') return null
    try {
      const records = await fetchArxivCandidates(
        {
          phrases: [],
          categories: [],
          timeWindowDays: 0,
          maxCandidates: 8,
          preciseTitle: title,
        },
        undefined,
      )
      const record = records.find((item) => item.isTarget === true) ?? records[0] ?? null
      if (record === null) return null
      return {
        id: record.id,
        source: record.source,
        title: record.title,
        authors: record.authors,
        published: record.published,
        url: record.absUrl,
        pdfUrl: record.pdfUrl,
        reason: '',
        score: 0,
        isTarget: true,
        abstract: record.abstract,
      }
    } catch {
      return null
    }
  }

  /**
   * Analyze the located target paper in the reader's template dimensions
   * (背景 / 动机 / 进展 / 原理方法 / 实验 / 贡献 / 局限 / 启发). Runs on the arXiv
   * abstract — a fast first read, not full-text. Optionally narrow to one
   * template dimension via `template` (default: the full dimension set).
   */
  async analyze(
    target: { title: string; abstract: string; published?: string },
    opts: { provider: string; model: string; template?: ReaderTemplateKey; signal?: AbortSignal; reasoningEffort?: string },
  ): Promise<{ text: string; template?: ReaderTemplateKey }> {
    const dimensionLines = Object.entries(READER_TEMPLATES)
      .filter(([key]) => opts.template === undefined || key === opts.template)
      .map(([key, dim]) => `【${dim.label}】${dim.instruction}`)
    const scope = opts.template === undefined
      ? '请按下列全部维度，对论文做结构化深度分析'
      : '请只针对该维度做归纳，不要展开其它维度'
    const system = [
      '你是学术论文深度分析助手（依据用户定义的精读模板）。',
      '根据提供的论文信息（标题、作者、年份、摘要），输出结构化、精准、克制的分析。只依据已有信息，不要编造摘要里没有的实验数字或结论；信息不足的维度如实说明"摘要未提及"。',
      scope,
      ...dimensionLines,
      '输出为 Markdown：每个维度用二级标题（## 维度名），正文分点；不写客套话、不重复标题。',
      FORMULA_RULE,
      LANGUAGE_RULE,
    ].join('\n')
    const user = `标题：${target.title}\n作者/年份：${target.published ?? ''}\n\n摘要：\n${target.abstract.trim()}`
    const raw = await this.llm.completeText({
      provider: opts.provider,
      model: opts.model,
      system,
      user,
      maxTokens: opts.template === undefined ? 5200 : 1800,
      signal: opts.signal,
      ...(opts.reasoningEffort !== undefined && opts.reasoningEffort !== '' ? { reasoningEffort: opts.reasoningEffort } : {}),
    })
    return { text: raw, template: opts.template }
  }
}
