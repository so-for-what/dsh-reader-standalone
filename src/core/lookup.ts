/**
 * Lookup clues: the “I already know which paper this is” path into the reader.
 *
 * Every other way of finding papers here starts from “you do not know the
 * paper” — a research need gets translated, expanded and fuzzily recalled.
 * When the user DOES know the paper (a title they saw in a talk, an arXiv id
 * from a reply, an author whose work they follow, a DOI on a journal page),
 * forcing that knowledge through the recall funnel is strictly worse: the
 * answer exists verbatim upstream, and the funnel can only re-derive it after
 * spending model quota.
 *
 * This module is the pure half: parse whatever the user pasted into structured
 * clues, and score each fetched record against those clues. It knows nothing
 * about HTTP or the model, so both rules are unit-testable without a network.
 *
 * Three design commitments:
 *
 * 1. **Parsing is conservative about identity, permissive about text.** An
 *    arXiv id or DOI found anywhere in the paste is trusted as an exact anchor
 *    (they are self-identifying), but everything else stays “free text” that
 *    the caller may treat as a title. We never invent a DOI or an id from a
 *    number that merely looks like one.
 * 2. **Author/period splitting only fires on real citation shapes.** A title
 *    legitimately contains commas (“Tactile Sensing: A Review, Part II”), so
 *    treating “text before the first comma” as an author list would silently
 *    search for the wrong thing. Splitting requires the whole string to look
 *    like `Authors. Title. Year`.
 * 3. **Scoring never invents a match.** A candidate that does not resemble the
 *    clues keeps a low score instead of being promoted to fill the list — the
 *    panel shows why each row matched, and an honest “weak match” is more
 *    useful than a confident wrong one.
 * @module dsh-reader/core/lookup
 */

import { normalizeTitle } from './references.ts'

/** Structured clues parsed out of whatever the user pasted. */
export interface LookupClues {
  /** Normalized arXiv id (no `arXiv:` prefix, no version suffix), '' when none. */
  arxivId: string
  /** Bare DOI (`10.xxxx/...`), '' when none. */
  doi: string
  /** The paper title, '' when the paste carried no title-like text. */
  title: string
  /** Author names as written, most specific first. */
  authors: string[]
  /** Four-digit publication year, '' when none. */
  year: string
}

/** Hard cap on how many author names one lookup may carry. */
export const MAX_LOOKUP_AUTHORS = 4

/** Empty clues (the identity element). */
export function emptyClues(): LookupClues {
  return { arxivId: '', doi: '', title: '', authors: [], year: '' }
}

/**
 * Whether a query is entirely CJK, i.e. one that every configured source will
 * almost certainly answer with nothing.
 *
 * arXiv, Semantic Scholar and OpenAlex index English metadata. A Chinese title
 * pasted from a Chinese-language note or a translated abstract therefore has no
 * chance of matching, and the failure is silent — the caller must say WHY
 * instead of showing an empty list, which reads as “this paper does not exist”.
 */
export function isCjkOnlyQuery(raw: string): boolean {
  const hasHan = /[\u4e00-\u9fff]/u.test(raw)
  if (!hasHan) return false
  // Any run of two or more Latin letters means there is something indexable.
  return !/[A-Za-z]{2,}/.test(raw)
}

/** Whether anything at all can be looked up with these clues. */
export function hasAnyClue(clues: LookupClues): boolean {
  return clues.arxivId !== '' || clues.doi !== '' || clues.title !== '' || clues.authors.length > 0
}

/**
 * Whether these clues identify one paper by *identifier* rather than by
 * description. An id/DOI hit is authoritative: the source either has that
 * record or does not, so the caller can skip ranking entirely.
 */
export function isExactAnchor(clues: LookupClues): boolean {
  return clues.arxivId !== '' || clues.doi !== ''
}

/** Trim trailing punctuation that belongs to the sentence, not to the id. */
function trimTail(value: string): string {
  return value.replace(/[.,;:、，。；：)\]}'"”’]+$/u, '').trim()
}

/** Modern (0704.0001) or legacy (cs/0601001) arXiv id, version stripped. */
const ARXIV_MODERN = /\b(\d{4}\.\d{4,5})(?:v\d+)?\b/
const ARXIV_LEGACY = /\b([a-z]{1,3}(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?\b/

/** Drop a trailing `vN` version suffix from an arXiv id. */
export function stripArxivVersion(id: string): string {
  return id.trim().replace(/v\d+$/i, '')
}

/** Pull an arXiv id out of a URL, a `arXiv:` prefix, or bare text. */
export function extractArxivId(raw: string): string {
  const text = raw.trim()
  if (text === '') return ''
  // A URL is the least ambiguous shape: take the path segment after abs/pdf.
  const fromUrl = /arxiv\.org\/(?:abs|pdf|format)\/([^?#\s]+)/i.exec(text)
  if (fromUrl !== null) {
    const segment = trimTail(fromUrl[1] ?? '')
    const modern = ARXIV_MODERN.exec(segment)
    if (modern !== null) return modern[1] ?? ''
    const legacy = ARXIV_LEGACY.exec(segment)
    if (legacy !== null) return legacy[1] ?? ''
  }
  // `arXiv:2405.12345v2` — the prefix makes the intent explicit.
  const prefixed = /arxiv\s*:\s*([0-9]{4}\.[0-9]{4,5}|[a-z]{1,3}(?:\.[A-Z]{2})?\/[0-9]{7})/i.exec(text)
  if (prefixed !== null) return prefixed[1] ?? ''
  // Bare id. Skipped when the same span is part of a DOI (10.48550/arXiv.2405.12345):
  // the DOI is the stronger identity there and is handled separately.
  const doi = extractDoi(text)
  if (doi !== '') {
    const insideDoi = /arxiv[./](\d{4}\.\d{4,5})/i.exec(doi)
    if (insideDoi !== null) return insideDoi[1] ?? ''
    // A DOI was found and it is not an arXiv DOI — do not read its digits as an id.
    const withoutDoi = text.replace(doi, ' ')
    const modern = ARXIV_MODERN.exec(withoutDoi)
    if (modern !== null) return modern[1] ?? ''
    return ''
  }
  const modern = ARXIV_MODERN.exec(text)
  if (modern !== null) return modern[1] ?? ''
  const legacy = ARXIV_LEGACY.exec(text)
  return legacy === null ? '' : (legacy[1] ?? '')
}

/** Bare DOI without the `https://doi.org/` wrapper or a trailing `doi:` label. */
export function extractDoi(raw: string): string {
  const match = /(10\.\d{4,9}\/[^\s"'<>,;]+)/.exec(raw)
  if (match === null) return ''
  return trimTail(match[1] ?? '')
}

/**
 * Split a reference-style line into author list + title.
 *
 * Only fires on the shape a bibliography actually uses — `Authors. Title. Year`
 * (or `Authors. Title, in: Venue, Year`) — and only when the leading segment
 * reads as a name list. Everything else stays one title string, because a false
 * positive here searches for the wrong paper and the user never finds out why.
 */
export function splitCitationLine(text: string): { authors: string[]; title: string } {
  const trimmed = text.trim()
  if (trimmed === '') return { authors: [], title: '' }
  // `Name1, Name2, and Name3. The Title. 2024`
  const shaped = /^(.{3,200}?)\.\s+([^.].{2,400}?)(?:\.\s*(?:19|20)\d{2}\b.*)?$/u.exec(trimmed)
  if (shaped !== null) {
    const authorPart = (shaped[1] ?? '').trim()
    const titlePart = trimTail(shaped[2] ?? '')
    const authors = splitAuthorList(authorPart)
    if (authors.length > 0 && looksLikeTitle(titlePart)) return { authors, title: titlePart }
  }
  return { authors: [], title: trimmed }
}

/**
 * Split `A, B and C` into names, accepting only name-shaped segments.
 *
 * This is a **tokenizer, not an intent check**: `Tactile Sensing, A Review` is
 * two two-word capitalised segments and splits happily. Deciding whether a
 * string is an author list at all is `splitCitationLine`'s job — it additionally
 * requires the tail to read as a title. Keep that split: name-shape alone has no
 * way to tell a title's comma from a name list's, and guessing here would
 * silently search for the wrong paper.
 */
export function splitAuthorList(text: string): string[] {
  const segments = text
    .split(/\s*(?:,|;|\band\b|&|、|，)\s*/u)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '')
  const out: string[] = []
  for (const segment of segments) {
    if (!looksLikePersonName(segment)) return []
    out.push(segment)
    if (out.length >= MAX_LOOKUP_AUTHORS) break
  }
  return out
}

/**
 * A person name in bibliography form.
 *
 * Two independent shapes, because the reader's library mixes both:
 * - **Latin**: 2–4 capitalised tokens, initials allowed (`V. Koltun`,
 *   `Chen Chen`), no digits.
 * - **CJK**: 2–4 Han characters with no spaces (`蔡俊煜`, `陈景润`). Requiring two
 *   Latin words rejected every Chinese name outright, which made a Chinese
 *   `作者：` field silently search for nothing.
 *
 * Both reject sentences, so a title can never masquerade as a name here.
 */
export function looksLikePersonName(value: string): boolean {
  const text = value.trim()
  if (text === '' || text.length > 60 || /\d/.test(text)) return false
  // CJK: a compact run of Han characters (allow the middle-dot separator used
  // by transliterated minority names, e.g. 爱新觉罗·溥仪).
  if (/^[\u4e00-\u9fff]{2,4}(?:[·•][\u4e00-\u9fff]{2,4})?$/u.test(text)) return true
  const tokens = text.split(/\s+/).filter((token) => token !== '')
  if (tokens.length < 2 || tokens.length > 4) return false
  return tokens.every((token) => /^[A-Z]\.?$|^[A-Z][a-zA-Z'’-]+$/u.test(token))
}

/** A title is prose, not a name list: it has a lowercase word and real length. */
export function looksLikeTitle(value: string): boolean {
  const text = value.trim()
  if (text.length < 8) return false
  const words = text.split(/\s+/).filter((word) => word !== '')
  if (words.length < 2) return false
  return words.some((word) => /^[a-z]/.test(word))
}

/** Field labels users naturally type (`author:`, `标题：`, `ti:`). */
const LABEL_PATTERNS: Array<{ key: 'title' | 'authors' | 'year'; regex: RegExp }> = [
  { key: 'title', regex: /(?:^|[\s,;，；])(?:title|ti|标题)\s*[:：=]\s*/i },
  { key: 'authors', regex: /(?:^|[\s,;，；])(?:author|authors|au|by|作者)\s*[:：=]\s*/i },
  { key: 'year', regex: /(?:^|[\s,;，；])(?:year|yr|年份|年)\s*[:：=]\s*/i },
]

/**
 * Parse free text into clues.
 *
 * Accepts, in any combination: an arXiv URL, `arXiv:2405.12345`, a bare arXiv
 * id, a DOI or doi.org link, a reference-style line, or a plain title. Anything
 * that survives identification becomes the title — which is what makes “paste
 * whatever you have” a single box instead of a form with a mode switch.
 */
export function parseLookupClues(raw: string): LookupClues {
  const source = (raw ?? '').trim()
  if (source === '') return emptyClues()

  // 1. Explicit field labels, when the user wrote them. `author:` / `标题：` win
  //    over heuristics because the user is stating the intent themselves. Each
  //    labelled value runs until the NEXT label, so `title: X author: Y` splits
  //    correctly regardless of order.
  const labelled: Partial<Record<'title' | 'authors' | 'year', string>> = {}
  const spans: Array<{ start: number; end: number; key: 'title' | 'authors' | 'year' }> = []
  for (const { key, regex } of LABEL_PATTERNS) {
    const match = regex.exec(source)
    if (match === null) continue
    spans.push({ start: match.index, end: match.index + match[0].length, key })
  }
  spans.sort((a, b) => a.start - b.start)
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index]!
    const until = index + 1 < spans.length ? spans[index + 1]!.start : source.length
    const value = source.slice(span.end, until).trim().replace(/[，,;；]+$/u, '')
    if (value !== '') labelled[span.key] = value
  }
  const hasLabels = spans.length > 0

  const arxivId = extractArxivId(hasLabels ? `${source} ${labelled.title ?? ''}` : source)
  const doi = extractDoi(source)

  // 2. Strip the identifiers so they cannot be mistaken for title words, and —
  //    when labels were used — strip the labelled segments too, since those
  //    values are already assigned to their fields. What remains is only ever
  //    the unlabelled prefix, if the user wrote one.
  let text = hasLabels ? source.slice(0, spans[0]!.start) : source
  if (arxivId !== '') {
    text = text
      .replace(/https?:\/\/arxiv\.org\/(?:abs|pdf|format)\/[^\s]+/gi, ' ')
      .replace(/arxiv\s*:\s*[0-9a-z./-]+/gi, ' ')
      .replace(new RegExp(arxivId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(v\\d+)?', 'g'), ' ')
  }
  if (doi !== '') text = text.replace(doi, ' ')
  text = text.replace(/\s+/g, ' ').trim()

  // 3. Title / authors / year.
  let title = (labelled.title ?? '').trim()
  let authors: string[] = labelled.authors === undefined ? [] : splitAuthorList(labelled.authors)
  if (labelled.authors !== undefined && authors.length === 0) {
    // A single author name is legitimate even though `splitAuthorList` wanted
    // ≥2 name-shaped segments. But a labelled value can also carry trailing
    // non-name text (`author: Vladlen Koltun tactile`), and taking the whole
    // string as one "name" produced the query `au:"Vladlen Koltun tactile"`,
    // which matches nothing. So take the longest name-shaped prefix and push the
    // remainder into the title instead of silently searching a nonsense author.
    const single = labelled.authors.trim()
    if (single !== '' && single.length <= 60) {
      const words = single.split(/\s+/).filter((word) => word !== '')
      let end = words.length
      while (end > 0 && !looksLikePersonName(words.slice(0, end).join(' '))) end -= 1
      if (end > 0) {
        authors = [words.slice(0, end).join(' ')]
        if (end < words.length) {
          const rest = words.slice(end).join(' ')
          if (title === '') title = rest
        }
      }
    }
  }
  if (title === '' && text !== '') {
    const cited = splitCitationLine(text)
    title = cited.title
    if (authors.length === 0) authors = cited.authors
  }
  let year = (labelled.year ?? '').trim()
  if (year === '') {
    // Take the LAST standalone four-digit year: in a citation the year trails,
    // and a leading year is more likely part of something else.
    const found = [...text.matchAll(/\b(19|20)\d{2}\b/g)].at(-1)
    if (found !== undefined) year = found[0]
  }
  year = /^(19|20)\d{2}$/.test(year) ? year : ''
  // A year that is still inside the title ("... 2024") reads as noise in the
  // query; the caller passes it as its own clue instead.
  if (year !== '' && title.endsWith(year)) title = trimTail(title.slice(0, -year.length))
  title = trimTail(title)
  // A pasted `"Title"` keeps its quotes through parsing; they are quoting, not
  // part of the title, and would otherwise be sent to arXiv inside the quoted
  // all:"…" expression (nested quotes break the query).
  title = title.replace(/^["“”'']+/, '').replace(/["“”'']+$/, '').trim()

  return {
    arxivId,
    doi,
    title: title.length > 400 ? title.slice(0, 400) : title,
    authors: authors.slice(0, MAX_LOOKUP_AUTHORS),
    year,
  }
}

// ─── matching ──────────────────────────────────────────────────────────────

/** Words that carry no identity in a title comparison. */
const TITLE_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'to', 'from',
  'at', 'by', 'via', 'over', 'under', 'its', 'their', 'towards', 'toward',
])

/** Identity-bearing words of a title (normalized, stopwords dropped). */
export function titleWords(title: string): string[] {
  return normalizeTitle(title)
    .split(' ')
    .filter((word) => word !== '' && !TITLE_STOPWORDS.has(word))
}

/**
 * How much two titles name the same paper, 0..1.
 *
 * Two independent signals, because each fails on a different shape:
 * - the **word-set Jaccard index** survives word order and punctuation noise;
 * - the **containment ratio** survives a subtitle being present on one side
 *   only (“Tactile Representation Learning” vs “Tactile Representation
 *   Learning: A Survey”), which Jaccard scores far too low.
 * The score is the larger of the two, so neither shape is systematically
 * under-scored.
 */
export function titleSimilarity(left: string, right: string): number {
  const a = titleWords(left)
  const b = titleWords(right)
  if (a.length === 0 || b.length === 0) return 0
  const setA = new Set(a)
  const setB = new Set(b)
  let shared = 0
  for (const word of setA) if (setB.has(word)) shared += 1
  const jaccard = shared / (setA.size + setB.size - shared)
  const containment = shared / Math.min(setA.size, setB.size)
  // Containment is only evidence when it is *strong* containment. One shared
  // word against a five-word title is 100% "containment" by definition, and
  // treating that as a match made a bare `Learning` score a perfect 1.0 against
  // every title starting with it. So: ≥2 shared words, or two one-word titles
  // that are genuinely the same word, or a halved score for a single shared
  // word against a longer title.
  const equalsSingleWord = setA.size === 1 && setB.size === 1 && shared === 1
  const containmentWeight = shared >= 2 || equalsSingleWord ? 1 : 0
  return Math.max(jaccard, containment * containmentWeight)
}

/** The surname + first name of one author, lowercased and normalized. */
function authorTokens(name: string): { surname: string; given: string } {
  const normalized = normalizeTitle(name)
  const tokens = normalized.split(' ').filter((token) => token !== '')
  if (tokens.length === 0) return { surname: '', given: '' }
  return { surname: tokens[tokens.length - 1] ?? '', given: tokens[0] ?? '' }
}

/**
 * Whether one author list plausibly contains the author the user named.
 *
 * Surname equality is required; the given name may match as a full name OR as
 * an initial (`V. Koltun` vs `Vladlen Koltun`), which is how bibliographies
 * actually differ from arXiv metadata.
 */
export function authorMatches(wanted: string, haystack: string): boolean {
  const needle = authorTokens(wanted)
  if (needle.surname === '' || haystack.trim() === '') return false
  for (const part of haystack.split(/,|;|\band\b|&/u)) {
    const candidate = authorTokens(part)
    if (candidate.surname !== needle.surname) continue
    if (needle.given === '' || candidate.given === '') return true
    if (candidate.given === needle.given) return true
    // Initial form on either side.
    if (candidate.given.length === 1 && needle.given.startsWith(candidate.given)) return true
    if (needle.given.length === 1 && candidate.given.startsWith(needle.given)) return true
  }
  return false
}

/**
 * A fetch-agnostic record the scorer can judge.
 *
 * Deliberately a structural superset of the recommender's `PaperRecord` (same
 * required fields, plus the optional DOI): the host adapters produce these and
 * the panel renders them through the same candidate type, so the two pipelines
 * can never drift into different shapes.
 */
export interface LookupRecord {
  id: string
  source: string
  title: string
  authors: string
  published: string
  /** Landing/abs page, '' when the source only knows an id. */
  absUrl: string
  /** Direct PDF link; '' for sources that do not host one (OpenAlex). */
  pdfUrl: string
  /** Full abstract as the source reports it ('' when absent). */
  abstract: string
  doi?: string
  venue?: string
  citationCount?: number
}

/** One scored candidate plus the human reason it matched. */
export interface ScoredLookup<T extends LookupRecord = LookupRecord> {
  record: T
  /** 0..100, comparable across sources. */
  score: number
  verdict: 'high' | 'medium' | 'low'
  /** Why it matched, one short Chinese phrase per signal. */
  matchedBy: string[]
}

/** Year extracted from an ISO-ish date (`2024-05-01` → `2024`). */
function yearOf(published: string): string {
  const match = /^(\d{4})/.exec(published.trim())
  return match === null ? '' : (match[1] ?? '')
}

/**
 * Score one fetched record against the user's clues.
 *
 * Order of authority: an identifier hit outranks any textual similarity — when
 * the arXiv id matches, nothing else can change the conclusion. Textual scoring
 * combines title similarity with author/year corroboration, so “same title,
 * wrong authors, ten years earlier” (a real hazard for a re-titled preprint)
 * does not land at the top by title alone.
 */
export function scoreLookupRecord<T extends LookupRecord>(record: T, clues: LookupClues): ScoredLookup<T> {
  const matchedBy: string[] = []
  let score = 0

  // The id comparison must be version-insensitive: `id_list` returns the entry's
  // id WITH its version (`1805.01934v2`), while the parsed clue is stripped
  // (`1805.01934`). Comparing raw ids made a perfect anchor score 0 — the exact
  // failure mode this whole feature exists to prevent.
  if (clues.arxivId !== '' && stripArxivVersion(record.id) === stripArxivVersion(clues.arxivId)) {
    matchedBy.push('arXiv id 精确命中')
    score = 100
  } else if (clues.doi !== '' && (record.doi ?? '').toLowerCase() === clues.doi.toLowerCase()) {
    matchedBy.push('DOI 精确命中')
    score = 100
  }

  if (score === 0 && clues.title !== '') {
    const similarity = titleSimilarity(clues.title, record.title)
    if (similarity > 0) {
      // Calibration: a title hit starts at 30, not 50. A one-word overlap with
      // a long title is 0.2 similarity, and mapping that to 59 would put noise
      // one point below “medium”. 0.55 (the “same paper, punctuation noise”
      // band) lands at 66 and an exact title at 95, so an id hit still outranks
      // every textual match while a genuine title hit clearly outranks the
      // recall funnel's leftovers.
      score = Math.round(30 + similarity * 65)
      if (similarity >= 0.85) matchedBy.push('标题高度吻合')
      else if (similarity >= 0.55) matchedBy.push('标题吻合')
      else matchedBy.push('标题部分吻合')
    }
  }

  // Author-only searches carry no textual signal; a neutral mid score keeps the
  // list usable without pretending there is a ranking behind it.
  if (score === 0 && clues.authors.length > 0 && clues.title === '') score = 60
  if (clues.authors.length > 0) {
    const hits = clues.authors.filter((name) => authorMatches(name, record.authors))
    if (hits.length > 0) {
      matchedBy.push(`作者吻合（${hits[0]}）`)
      score += 6
    } else if (score > 0) {
      // Textual match with the wrong author list: keep it, but never above a
      // corroborated match. (A preprint vs. its published version differs here.)
      score -= 6
    }
  }

  if (clues.year !== '') {
    const candidateYear = yearOf(record.published)
    if (candidateYear !== '') {
      const delta = Math.abs(Number(candidateYear) - Number(clues.year))
      if (delta === 0) {
        matchedBy.push('年份吻合')
        score += 4
      } else if (delta <= 1) {
        matchedBy.push('年份接近')
        score += 2
      } else if (score > 0) {
        // arXiv v1 of a 2019 paper published in 2018 is normal; five years off
        // is a different paper.
        score -= Math.min(10, delta)
      }
    }
  }

  // Author-only lookups have no textual signal at all; give them a neutral
  // mid score so the list is usable without pretending to rank them.
  if (score === 0 && clues.authors.length > 0 && clues.title === '') score = 60

  const clamped = Math.max(0, Math.min(100, score))
  const verdict: ScoredLookup['verdict'] = clamped >= 85 ? 'high' : clamped >= 60 ? 'medium' : 'low'
  return { record, score: clamped, verdict, matchedBy }
}

/**
 * Every identity a record carries, normalized for comparison.
 *
 * A paper does not have ONE id: Semantic Scholar reports the arXiv id as its id
 * and the DOI in `externalIds.DOI`, while OpenAlex reports the DOI as its id and
 * has no arXiv id at all. Keying on a single string listed such a paper twice,
 * and no amount of normalizing one id fixes it — the two sources simply speak
 * different id spaces. So a record's identity is the SET of ids it knows, and
 * two records are the same paper when any member overlaps.
 */
export function recordKeys(record: Pick<LookupRecord, 'id' | 'doi'>): string[] {
  const keys: string[] = []
  const id = record.id.trim()
  const doiFromId = /^doi:(.+)$/i.exec(id)
  if (doiFromId !== null) {
    keys.push(`doi:${(doiFromId[1] ?? '').toLowerCase()}`)
  } else if (id !== '') {
    keys.push(stripArxivVersion(id))
  }
  if (record.doi !== undefined && record.doi.trim() !== '') {
    keys.push(`doi:${record.doi.trim().replace(/^https?:\/\/doi\.org\//i, '').toLowerCase()}`)
  }
  return [...new Set(keys)]
}

/**
 * The primary de-duplication key for one record (the first of `recordKeys`).
 *
 * Exported for tests and for callers that need a single stable string; the
 * ranking itself de-dupes on the whole set (see `rankLookupRecords`).
 */
export function recordKey(record: Pick<LookupRecord, 'id' | 'doi'>): string {
  return recordKeys(record)[0] ?? ''
}

/** Rank records by score (stable: ties keep source order), de-duplicated by paper. */
export function rankLookupRecords<T extends LookupRecord>(
  records: readonly T[],
  clues: LookupClues,
  limit = 30,
): ScoredLookup<T>[] {
  // De-dupe on the whole identity SET (see `recordKeys`): a record joins the
  // existing entry that shares ANY id with it. `alias` maps every id we have
  // seen to the entry that owns it, so an arXiv-id row and a DOI row for the
  // same paper collapse even though neither id appears in the other record.
  const entries: ScoredLookup<T>[] = []
  const alias = new Map<string, ScoredLookup<T>>()
  for (const record of records) {
    if (record.id === '' || record.title.trim() === '') continue
    const keys = recordKeys(record)
    if (keys.length === 0) continue
    const scored = scoreLookupRecord(record, clues)
    const owners = [...new Set(keys.map((key) => alias.get(key)).filter((entry): entry is ScoredLookup<T> => entry !== undefined))]
    if (owners.length === 0) {
      entries.push(scored)
      for (const key of keys) alias.set(key, scored)
      continue
    }
    // Keep the better-scored copy (its score is the one shown), merge the
    // evidence from all of them, and re-point every alias at the survivor.
    const best = owners.reduce((winner, entry) => (entry.score > winner.score ? entry : winner), owners[0]!)
    best.matchedBy = [...new Set([...best.matchedBy, ...scored.matchedBy, ...owners.flatMap((entry) => entry.matchedBy)])]
    // Prefer the copy that can actually be downloaded when scores tie.
    if (scored.score > best.score) {
      best.record = scored.record
      best.score = scored.score
      best.verdict = scored.verdict
    } else if (scored.score === best.score && best.record.pdfUrl === '' && scored.record.pdfUrl !== '') {
      best.record = scored.record
    }
    for (const key of keys) alias.set(key, best)
    for (const entry of owners) {
      if (entry !== best) {
        const index = entries.indexOf(entry)
        if (index >= 0) entries.splice(index, 1)
      }
    }
    for (const [key, entry] of alias) if (entry === owners.find((owner) => owner !== best)) alias.set(key, best)
  }
  return entries
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, limit))
}
