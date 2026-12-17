/**
 * Lookup service: find a paper you can already name.
 *
 * The recommend funnel answers “what should I read about X?”. This answers the
 * opposite question — “where is this specific paper?” — and it must not spend
 * model quota doing it, because the answer is already indexed somewhere.
 *
 * Three sources, each covering a shape the others miss:
 *
 * - **arXiv** — authoritative for preprints. Ids are fetched through `id_list`
 *   (an exact fetch, not a search), titles through a verbatim `all:"..."` query,
 *   authors through `au:"..."` combined with the title/year when known.
 * - **Semantic Scholar** — a real index with venues and citation counts, and it
 *   covers published work arXiv does not. Its `/paper/search/match` endpoint is
 *   built for exactly this: give it a title, get the one paper it is.
 * - **OpenAlex** — free, no key, and the only one that reliably resolves a DOI
 *   to a title/venue. Used as the DOI resolver and the cross-check for work that
 *   lives outside arXiv and appears thin in S2.
 *
 * The fetch implementation is injectable (`fetchImpl`), like the recommend
 * sources, so the routing/parsing rules are testable without a network.
 * @module dsh-reader/host/lookup
 */

import type { ReaderEnvelope, ReaderErrorCode } from '../core/types.ts'
import {
  emptyClues,
  hasAnyClue,
  isCjkOnlyQuery,
  isExactAnchor,
  parseLookupClues,
  rankLookupRecords,
  type LookupClues,
  type LookupRecord,
  type ScoredLookup,
} from '../core/lookup.ts'
import type { PaperRecord } from './recommend.ts'
import { atomAuthors, atomField, splitAtomEntries } from './recommend.ts'
import { semanticScholarApiKey, semanticScholarHeaders } from './semantic-scholar.ts'
import { describeFetchError } from './net.ts'
import { LIBRARY_DIR_NAME } from './library.ts'
import { matchCandidatesToLibrary, type LibraryPaper } from '../core/library-match.ts'
import type { WorkspaceGate } from './gate.ts'
import type { RecommenderCandidate } from '../core/types.ts'
import { promises as fs } from 'node:fs'
import type { Dirent } from 'node:fs'
import path from 'node:path'

const fail = (code: ReaderErrorCode, message: string): ReaderEnvelope<never> => ({ ok: false, error: { code, message } })
const ok = <T,>(value: T): ReaderEnvelope<T> => ({ ok: true, value })

const ARXIV_API = 'https://export.arxiv.org/api/query'
const S2_MATCH_API = 'https://api.semanticscholar.org/graph/v1/paper/search/match'
const OPENALEX_WORKS = 'https://api.openalex.org/works'

/** Per-call time budget: a lookup is an interactive action, not a batch job. */
const LOOKUP_TIMEOUT_MS = 10_000

/**
 * Attempts per call, and how long to wait between them.
 *
 * A lookup is an *interactive* action — the user is staring at a spinner — so
 * the retry budget is far tighter than the recommender's batch budget. Measured
 * worst case with the recommender's numbers: three sources in series, each
 * retrying three times with 1.2s/2.4s backoff, is >30s before the user sees
 * “nothing found”. That is worse than a fast honest failure, because the user
 * can just press the button again.
 *
 * 429 is also deliberately NOT retried hard: measured against this campus
 * egress, both OpenAlex (“free daily budget … used up, resets at midnight UTC”)
 * and Semantic Scholar answer 429 for minutes-to-a-day at a time. Retrying that
 * only delays the answer that arXiv could already give.
 */
const LOOKUP_MAX_ATTEMPTS = 2
const LOOKUP_RETRY_BASE_MS = 400

/** How many records one lookup may return. */
const LOOKUP_LIMIT = 20

/** Author-only searches return a lot; keep the pool modest and cheap. */
const AUTHOR_POOL = 40

/** Serialise arXiv calls onto the same ≥1.2s grid the recommender uses. */
let arxivNextSlot = 0
async function arxivThrottle(): Promise<void> {
  const now = Date.now()
  const wait = Math.max(0, arxivNextSlot - now)
  // Tighter than the recommender's 1200ms grid: a lookup issues one or two
  // calls, not a 1000-result pool, and the user is waiting on it.
  arxivNextSlot = Math.max(now, arxivNextSlot) + 300
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
}

/** Escape a value for an arXiv boolean query (`"` and `\` are the risky pair). */
function arxivQuote(value: string): string {
  return value.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim()
}

// ─── URL builders (pure, exported for the tests) ───────────────────────────

/** arXiv `id_list` URL — an exact fetch by id, no relevance search. */
export function arxivIdListUrl(ids: readonly string[], maxResults = 10): string {
  const url = new URL(ARXIV_API)
  url.searchParams.set('id_list', ids.join(','))
  url.searchParams.set('max_results', String(maxResults))
  return url.toString()
}

/**
 * arXiv search URL built from the clues.
 *
 * Each clue is ANDed when another one is present (author + title is a much
 * better query than either alone) but a single clue stands alone. A title-like
 * clue is quoted verbatim in `all:`, which is the only form that survives
 * titles carrying coined names.
 */
export function arxivClueQueryUrl(clues: LookupClues, maxResults = AUTHOR_POOL): string {
  const parts: string[] = []
  const haveTitle = clues.title.trim() !== ''
  const haveAuthors = clues.authors.length > 0
  if (haveTitle) {
    const title = arxivQuote(clues.title)
    // With an author filter present, the title must hold; alone, the title's
    // signal words are ORed in as well so a slightly mis-remembered title still
    // reaches the ranker instead of dead-ending on zero hits.
    parts.push(haveAuthors ? `(ti:"${title}" OR abs:"${title}")` : `all:"${title}"`)
  }
  if (haveAuthors) {
    const authorExpr = clues.authors
      .map((name) => `au:"${arxivQuote(name)}"`)
      .join(' OR ')
    parts.push(clues.authors.length === 1 ? authorExpr : `(${authorExpr})`)
  }
  if (clues.year !== '') parts.push(`submittedDate:[${clues.year}01010000 TO ${clues.year}12312359]`)
  if (parts.length === 0) return ''
  const url = new URL(ARXIV_API)
  url.searchParams.set('search_query', parts.join(' AND '))
  url.searchParams.set('max_results', String(maxResults))
  url.searchParams.set('sortBy', 'relevance')
  url.searchParams.set('sortOrder', 'descending')
  return url.toString()
}

/** Semantic Scholar title-match URL (their purpose-built “the paper is this”). */
export function semanticScholarMatchUrl(title: string): string {
  const url = new URL(S2_MATCH_API)
  url.searchParams.set('query', title.trim())
  url.searchParams.set('fields', 'title,abstract,authors,year,publicationDate,externalIds,url,venue,citationCount,openAccessPdf')
  return url.toString()
}

/** Semantic Scholar paper URL by S2 / arXiv / DOI id (used for the DOI path). */
export function semanticScholarPaperUrl(id: string): string {
  const url = new URL(`https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(id)}`)
  url.searchParams.set('fields', 'title,abstract,authors,year,publicationDate,externalIds,url,venue,citationCount,openAccessPdf')
  return url.toString()
}

/** OpenAlex single-work URL by DOI (the DOI resolver). */
export function openAlexDoiUrl(doi: string): string {
  const url = new URL(`${OPENALEX_WORKS}/https://doi.org/${doi}`)
  return url.toString()
}

/** OpenAlex search URL, constrained to title words when a title is given. */
export function openAlexLookupUrl(clues: LookupClues, perPage = 10): string {
  const url = new URL(OPENALEX_WORKS)
  const filters: string[] = []
  if (clues.title !== '') {
    // `title.search` is OpenAlex's own title-indexed search and is far tighter
    // than a general `search=`, which matches abstracts and drifts.
    url.searchParams.set('search', clues.title.trim())
    filters.push('title.search:' + clues.title.trim().replace(/[,:]/g, ' '))
  }
  if (clues.authors.length > 0) filters.push('raw_author_name.search:' + clues.authors[0]!.replace(/[,:]/g, ' '))
  if (clues.year !== '') filters.push(`publication_year:${clues.year}`)
  if (filters.length > 0) url.searchParams.set('filter', filters.join(','))
  url.searchParams.set('per-page', String(perPage))
  url.searchParams.set('select', 'id,doi,title,authorships,publication_year,publication_date,primary_location,cited_by_count,abstract_inverted_index')
  return url.toString()
}

// ─── response parsing (pure, exported for the tests) ───────────────────────

/** One arXiv Atom record → the recommender's paper shape. */
export function parseArxivEntries(xml: string): PaperRecord[] {
  const records: PaperRecord[] = []
  for (const entry of splitAtomEntries(xml)) {
    const id = (atomField(entry, 'id') || '').split('/abs/').pop() ?? ''
    const title = atomField(entry, 'title')
    if (id === '' || title === '') continue
    records.push({
      id,
      source: 'arxiv',
      title,
      authors: atomAuthors(entry),
      published: atomField(entry, 'published').slice(0, 10),
      abstract: atomField(entry, 'summary'),
      absUrl: `https://arxiv.org/abs/${id}`,
      pdfUrl: `https://arxiv.org/pdf/${id}`,
    })
  }
  return records
}

/** One S2 paper record → the shared record shape (null when unusable). */
export function parseS2LookupRecord(raw: unknown): LookupRecord | null {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  if (title === '') return null
  const external = (typeof record.externalIds === 'object' && record.externalIds !== null
    ? record.externalIds
    : {}) as Record<string, unknown>
  const arxiv = typeof external.ArXiv === 'string' ? external.ArXiv.trim() : ''
  const doi = typeof external.DOI === 'string' ? external.DOI.trim() : ''
  const paperId = typeof record.paperId === 'string' ? record.paperId.trim() : ''
  // Same id-space rule as the recommend source: prefer the arXiv id so one paper
  // is one row everywhere downstream.
  const id = arxiv !== '' ? arxiv : paperId !== '' ? paperId : doi !== '' ? `doi:${doi}` : ''
  if (id === '') return null
  const authors = Array.isArray(record.authors)
    ? record.authors
        .map((item) => {
          const entry = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
          return typeof entry.name === 'string' ? entry.name.trim() : ''
        })
        .filter((name) => name !== '')
        .join(', ')
    : ''
  const openPdf = (typeof record.openAccessPdf === 'object' && record.openAccessPdf !== null
    ? record.openAccessPdf
    : {}) as Record<string, unknown>
  const openPdfUrl = typeof openPdf.url === 'string' ? openPdf.url.trim() : ''
  const year = typeof record.year === 'number' ? String(record.year) : ''
  const published = typeof record.publicationDate === 'string' && record.publicationDate !== ''
    ? record.publicationDate.slice(0, 10)
    : year !== '' ? `${year}-01-01` : ''
  return {
    id,
    source: 'semantic-scholar',
    title,
    authors,
    published,
    absUrl: typeof record.url === 'string' && record.url !== ''
      ? record.url
      : arxiv !== '' ? `https://arxiv.org/abs/${arxiv}` : '',
    pdfUrl: arxiv !== '' ? `https://arxiv.org/pdf/${arxiv}` : openPdfUrl,
    abstract: typeof record.abstract === 'string' ? record.abstract : '',
    doi,
    ...(typeof record.venue === 'string' && record.venue !== '' ? { venue: record.venue } : {}),
    ...(typeof record.citationCount === 'number' ? { citationCount: record.citationCount } : {}),
  }
}

/** OpenAlex's inverted abstract index → plain text ('' when absent). */
export function openAlexAbstract(inverted: unknown): string {
  if (typeof inverted !== 'object' || inverted === null) return ''
  const pairs: Array<[number, string]> = []
  for (const [word, positions] of Object.entries(inverted as Record<string, unknown>)) {
    if (!Array.isArray(positions)) continue
    for (const position of positions) {
      if (typeof position === 'number') pairs.push([position, word])
    }
  }
  return pairs.sort((a, b) => a[0] - b[0]).map((pair) => pair[1]).join(' ')
}

/** One OpenAlex work → the shared record shape (null when unusable). */
export function parseOpenAlexLookupRecord(raw: unknown): LookupRecord | null {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  if (title === '') return null
  const rawDoi = typeof record.doi === 'string' ? record.doi : ''
  const doi = rawDoi.replace(/^https?:\/\/doi\.org\//i, '')
  const openalexId = typeof record.id === 'string' ? (record.id.split('/').pop() ?? '') : ''
  const id = doi !== '' ? `doi:${doi}` : openalexId !== '' ? openalexId : ''
  if (id === '') return null
  const authorships = Array.isArray(record.authorships) ? record.authorships : []
  const authors = authorships
    .map((item) => {
      const entry = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
      const author = (typeof entry.author === 'object' && entry.author !== null ? entry.author : {}) as Record<string, unknown>
      return typeof author.display_name === 'string' ? author.display_name.trim() : ''
    })
    .filter((name) => name !== '')
    .join(', ')
  const location = (typeof record.primary_location === 'object' && record.primary_location !== null
    ? record.primary_location
    : {}) as Record<string, unknown>
  const source = (typeof location.source === 'object' && location.source !== null ? location.source : {}) as Record<string, unknown>
  const venue = typeof source.display_name === 'string' ? source.display_name : ''
  const year = typeof record.publication_year === 'number' ? String(record.publication_year) : ''
  const published = typeof record.publication_date === 'string' && record.publication_date !== ''
    ? record.publication_date.slice(0, 10)
    : year !== '' ? `${year}-01-01` : ''
  // OpenAlex knows the DOI landing page, not a PDF. `pdfUrl` stays empty so the
  // card offers “online” instead of a download that the host would refuse.
  return {
    id,
    source: 'openalex',
    title,
    authors,
    published,
    absUrl: doi !== '' ? `https://doi.org/${doi}` : typeof record.id === 'string' ? record.id : '',
    pdfUrl: '',
    abstract: openAlexAbstract(record.abstract_inverted_index),
    doi,
    ...(venue !== '' ? { venue } : {}),
    ...(typeof record.cited_by_count === 'number' ? { citationCount: record.cited_by_count } : {}),
  }
}

/** The `data` array of an S2 title-match response (0 or 1 entries). */
export function parseS2MatchResponse(json: unknown): unknown[] {
  const payload = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
  return Array.isArray(payload.data) ? payload.data : []
}

/** The `results` array of an OpenAlex works response. */
export function parseOpenAlexResults(json: unknown): unknown[] {
  const payload = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
  return Array.isArray(payload.results) ? payload.results : []
}

// ─── service ───────────────────────────────────────────────────────────────

/** One lookup result, shaped for the recommend panel's candidate list. */
export interface LookupResult {
  /** The clues actually used (echoed so the panel can show what it searched). */
  clues: LookupClues
  /** Ranked candidates, best first. */
  candidates: RecommenderCandidate[]
  /** Sources consulted successfully. */
  usedSources: string[]
  /** Source labels that failed (a partial answer is still an answer). */
  failedSources: string[]
  /** How many raw records were fetched before ranking. */
  fetched: number
  /**
   * A machine-readable reason the answer is empty that the panel must render
   * (currently: a CJK-only query against English-only indexes). Absent = the
   * empty result speaks for itself.
   */
  emptyReason?: 'cjk-only'
}

/**
 * Workspace-gated clue lookup: parse what the user pasted, query the sources
 * that can answer it, and rank the records against the clues.
 *
 * Never throws: each source is independent, and one failing must not hide what
 * the others found (the same rule the recommend pool follows).
 */
export class LookupService {
  constructor(
    private readonly gate: WorkspaceGate,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /**
   * Run one lookup.
   * @param cwd - workspace root (must pass the gate).
   * @param raw - whatever the user pasted (title / id / DOI / author / citation).
   * @param overrides - explicit field values from the expanded form; they win
   *   over the parsed ones so a user correcting one field does not have to
   *   re-type the rest.
   */
  async lookup(
    cwd: string,
    raw: string,
    overrides: Partial<Pick<LookupClues, 'title' | 'authors' | 'year' | 'arxivId' | 'doi'>> = {},
  ): Promise<ReaderEnvelope<LookupResult>> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return fail(verdict.error.code, verdict.error.message)

    const parsed = parseLookupClues(raw)
    const clues: LookupClues = {
      arxivId: (overrides.arxivId ?? parsed.arxivId).trim(),
      doi: (overrides.doi ?? parsed.doi).trim(),
      title: (overrides.title ?? parsed.title).trim(),
      authors: (overrides.authors ?? parsed.authors).map((name) => name.trim()).filter((name) => name !== ''),
      year: (overrides.year ?? parsed.year).trim(),
    }
    if (!hasAnyClue(clues)) {
      return fail('internal', '没有可检索的线索：请给出标题、arXiv id、DOI 或作者')
    }

    // Every configured source indexes ENGLISH metadata. A Chinese-only clue has
    // no chance of matching, and an unexplained empty list reads as “this paper
    // does not exist” — so the reason travels back with the result.
    const cjkOnly = isCjkOnlyQuery(clues.title === '' ? raw : clues.title) && clues.arxivId === '' && clues.doi === ''

    const records: LookupRecord[] = []
    const usedSources: string[] = []
    const failedSources: string[] = []
    const failureNotes: string[] = []

    /** Run one source; a failure is recorded, never thrown. */
    const attempt = async (label: string, task: () => Promise<LookupRecord[]>): Promise<void> => {
      try {
        const found = await task()
        records.push(...found)
        if (!usedSources.includes(label)) usedSources.push(label)
      } catch (error) {
        if (!failedSources.includes(label)) failedSources.push(label)
        const note = describeFetchError(error, label)
        if (!failureNotes.includes(note)) failureNotes.push(note)
      }
    }

    // The three sources are INDEPENDENT, so they run CONCURRENTLY. Serially, a
    // single rate-limited source sat in front of the others: measured 34s for a
    // Chinese-only query whose every source was going to fail anyway, because
    // each one burned its full retry budget before the next was even tried.
    // `attempt` records its own outcome, so ordering never mattered — only the
    // waiting did.
    const tasks: Array<Promise<void>> = []

    // 1. Exact identifiers — authoritative when they hit.
    if (clues.arxivId !== '') {
      tasks.push(attempt('arXiv', async () => parseArxivEntries(await this.fetchText(arxivIdListUrl([clues.arxivId])))))
    }
    if (clues.doi !== '') {
      tasks.push(attempt('OpenAlex', async () => {
        const record = parseOpenAlexLookupRecord(await this.fetchJson(openAlexDoiUrl(clues.doi)))
        return record === null ? [] : [record]
      }))
      tasks.push(attempt('Semantic Scholar', async () => {
        const record = parseS2LookupRecord(await this.fetchJson(semanticScholarPaperUrl(`DOI:${clues.doi}`)))
        return record === null ? [] : [record]
      }))
    }
    // 2. Textual clues. Run together with the identifier passes: a DOI lookup
    //    that misses (a non-arXiv DOI, a typo) then still gets a title answer
    //    instead of an empty screen, and the ranking already prefers whatever
    //    the identifiers found.
    if (clues.title !== '') {
      tasks.push(attempt('arXiv', async () => parseArxivEntries(await this.fetchText(arxivClueQueryUrl(clues)))))
      tasks.push(attempt('Semantic Scholar', async () => {
        const raw = await this.fetchJson(semanticScholarMatchUrl(clues.title))
        return parseS2MatchResponse(raw)
          .map(parseS2LookupRecord)
          .filter((record): record is LookupRecord => record !== null)
      }))
    } else if (clues.authors.length > 0) {
      // Author-only: arXiv is the only one of the three with a usable author
      // filter (OpenAlex's raw_author_name is unreliable for the same reason).
      tasks.push(attempt('arXiv', async () => parseArxivEntries(await this.fetchText(arxivClueQueryUrl(clues)))))
    }
    // OpenAlex is the cross-check: it covers journal/conference work arXiv
    // cannot see, and its title search is tighter than S2's full-text one.
    if (clues.title !== '' || clues.authors.length > 0) {
      tasks.push(attempt('OpenAlex', async () => {
        const raw = await this.fetchJson(openAlexLookupUrl(clues))
        return parseOpenAlexResults(raw)
          .map(parseOpenAlexLookupRecord)
          .filter((record): record is LookupRecord => record !== null)
      }))
    }
    await Promise.all(tasks)

    const ranked = rankLookupRecords(records, clues, LOOKUP_LIMIT)
    // Mark the copies already on disk, exactly like a recommend round does, so a
    // card offers “open the local copy” instead of a duplicate download.
    const papers = await this.libraryPapers(path.join(verdict.canonical, LIBRARY_DIR_NAME))
    const inLibrary = matchCandidatesToLibrary(
      ranked.map((entry) => ({ id: entry.record.id, title: entry.record.title })),
      papers,
    )

    return ok({
      clues,
      candidates: ranked.map((entry) => this.toCandidate(entry, inLibrary)),
      usedSources,
      // Surface the *reason*, not just the label: a proxy the host cannot see
      // and a throttled API look identical to the user otherwise.
      failedSources: failedSources.map((label) => {
        const note = failureNotes.find((text) => text.includes(label)) ?? failureNotes[0]
        return note === undefined ? label : `${label}：${note}`
      }),
      fetched: records.length,
      ...(cjkOnly && ranked.length === 0 ? { emptyReason: 'cjk-only' as const } : {}),
    })
  }

  /** One scored record → the panel's candidate shape. */
  private toCandidate(scored: ScoredLookup, inLibrary: Map<string, string>): RecommenderCandidate {
    const record = scored.record
    return {
      id: record.id,
      source: record.source,
      title: record.title,
      authors: record.authors,
      published: record.published,
      url: record.absUrl,
      pdfUrl: record.pdfUrl,
      // `reason` carries the *evidence* here, not a model's opinion: a lookup
      // has no model in the loop and must not pretend otherwise.
      reason: scored.matchedBy.length > 0
        ? `命中依据：${scored.matchedBy.join(' · ')}`
        : '线索相似度较低，可能是同名或相关论文',
      score: scored.score,
      verdict: scored.verdict,
      ...(record.venue !== undefined && record.venue !== '' ? { venue: record.venue } : {}),
      ...(record.citationCount !== undefined ? { citationCount: record.citationCount } : {}),
      // A lookup answers “which paper is this”, so the abstract is the payload —
      // the card shows it without a second round trip.
      ...(record.abstract.trim() !== '' ? { abstract: record.abstract.trim().slice(0, 700) } : {}),
      ...(inLibrary.has(record.id) ? { inLibrary: inLibrary.get(record.id)! } : {}),
    }
  }

  /** GET text with retries for 429/5xx and a per-call timeout. */
  private async fetchText(url: string): Promise<string> {
    const response = await this.fetchWithRetry(url, {})
    return await response.text()
  }

  /** GET JSON with retries; an S2 key is attached when one is configured. */
  private async fetchJson(url: string): Promise<unknown> {
    const headers = url.includes('semanticscholar.org')
      ? semanticScholarHeaders(semanticScholarApiKey())
      : {}
    const response = await this.fetchWithRetry(url, headers)
    return (await response.json()) as unknown
  }

  /** Shared retry/timeout wrapper — the one place a lookup talks to the network. */
  private async fetchWithRetry(url: string, headers: Record<string, string>): Promise<Response> {
    let lastError: unknown = new Error('lookup 无响应')
    for (let attempt = 1; attempt <= LOOKUP_MAX_ATTEMPTS; attempt += 1) {
      // arXiv and S2 both throttle by egress IP; keep the same serial grid the
      // recommender learned to respect.
      if (url.includes('arxiv.org')) await arxivThrottle()
      try {
        const response = await this.fetchImpl(url, {
          headers,
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        })
        // 429 is a rate-limit verdict, not a hiccup: honour `Retry-After` only
        // when it is short, otherwise treat it as “this source is unavailable”
        // and let the other sources answer. A long-but-eventually-successful
        // retry is useless to someone waiting on a spinner.
        if (response.status === 429) {
          const retryAfter = Number(response.headers.get('retry-after') ?? '')
          const shortRetry = Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 2
          if (shortRetry && attempt < LOOKUP_MAX_ATTEMPTS) {
            await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000))
            continue
          }
          throw new Error('HTTP 429（该数据源限流）')
        }
        if (response.status >= 500) {
          lastError = new Error(`HTTP ${response.status}`)
          if (attempt < LOOKUP_MAX_ATTEMPTS) {
            await new Promise((resolve) => setTimeout(resolve, LOOKUP_RETRY_BASE_MS * attempt))
            continue
          }
          throw lastError
        }
        if (!response.ok) {
          // 404 on an id/DOI is a definitive “no such record”, not a failure to
          // retry — surface it as an empty result so the other sources still run.
          if (response.status === 404) {
            return new Response('', { status: 200, headers: { 'content-type': 'text/plain' } })
          }
          throw new Error(`HTTP ${response.status}`)
        }
        return response
      } catch (error) {
        lastError = error
        if (attempt >= LOOKUP_MAX_ATTEMPTS) break
        await new Promise((resolve) => setTimeout(resolve, LOOKUP_RETRY_BASE_MS * attempt))
      }
    }
    throw lastError
  }

  /** Walk the library for its PDFs (depth-capped, best-effort). */
  private async libraryPapers(libDir: string): Promise<LibraryPaper[]> {
    const out: LibraryPaper[] = []
    const visit = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (depth > 4) return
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
}

/** Empty clues re-exported so hosts do not need a second import path. */
export { emptyClues }
