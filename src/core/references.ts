/**
 * Reference-parsing pure helpers (shared): locate the References/Bibliography
 * section of a paper's full text, split it into numbered entries, and extract
 * the best-effort fields (title / authors / year / venue) that the references
 * panel shows and turns into BibTeX. Also `normalizeTitle`, the title
 * fingerprint reused by the citation graph (feature F).
 *
 * Everything here is a pure function over strings — no Node or DOM APIs — so
 * the heuristics are fully unit-testable.
 * @module dsh-reader/core/references
 */

/** One parsed reference. */
export interface ReferenceEntry {
  /** 1-based ordinal as it appears in the paper. */
  index: number
  /** The normalized text the entry was parsed from (minus the marker). */
  raw: string
  /** Best-effort title (may be empty when the style is unparsable). */
  title: string
  /** Best-effort author string (may be empty). */
  authors: string
  /** 4-digit year when one was found (may be ''). */
  year: string
  /** Best-effort venue (journal / proceedings), may be ''. */
  venue: string
}

/** Result of a references extraction (host fills the section, entries are pure). */
export interface ReferenceList {
  /** The section text the entries were parsed from ('' when none found). */
  section: string
  entries: ReferenceEntry[]
  /**
   * How the section was located: a standard heading, a fallback "looks like
   * a numbered list" heuristic (scan / no heading), or nothing at all.
   */
  found: 'heading' | 'like' | 'none'
}

/** Reference-section heading lines (case-insensitive, trimmed). */
const REF_HEADINGS: readonly string[] = [
  'references',
  'references:',
  'bibliography',
  'bibliography:',
  'references [1]',
  '参考文献',
  '参考⽂献',
  'references and notes [1]',
]

/**
 * Find the index just past the references-section heading, or -1 when no
 * heading is present or the heading sits in the first third of the text
 * (a paper that lists "References" mid-document usually means a citation-style
 * heading, not the end-of-paper list — we still accept it as a fallback).
 */
export function findReferencesStart(text: string): number {
  const lines = text.split('\n')
  let fallback = -1
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim()
    const lower = trimmed.toLowerCase()
    if (REF_HEADINGS.some((heading) => heading === lower)) {
      const at = lines.slice(0, index + 1).join('\n').length
      // A heading past 40% of the document is almost certainly the real list.
      if (index > lines.length * 0.4) return at + (index < lines.length - 1 ? 1 : 0)
      if (fallback === -1) fallback = at + 1
    }
  }
  return fallback
}

/**
 * Locate where a numbered reference list *likely* begins when no standard
 * heading is found — the first line that opens a *bracketed* numbered entry
 * (`[1]`). Used as a fallback for scanned / oddly-structured PDFs whose list
 * has no "References" title. Deliberately avoids bare `1.` / `1)` markers:
 * body text routinely opens "1) Introduction"-style subsection headings, but
 * a real reference list is almost always `[n]`-bracketed. Returns the byte
 * index right before that line, or -1 when nothing reference-like is present.
 */
export function findReferenceLikeStart(text: string): number {
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim()
    if (trimmed === '') continue
    if (/^\[\d{1,3}\]/.test(trimmed)) {
      return lines.slice(0, index).join('\n').length + (index > 0 ? 1 : 0)
    }
  }
  return -1
}

/** Whether a line opens a numbered reference entry. */
export function isEntryStart(line: string): boolean {
  const trimmed = line.trim()
  return /^\[\d{1,3}\]/.test(trimmed) || /^\d{1,3}\.\s+\S/.test(trimmed) || /^\d{1,3}\)\s+\S/.test(trimmed)
}

/**
 * Whether a line opens an UNNUMBERED reference entry.
 *
 * AAAI / ACM / NeurIPS author-year style prints no ordinal at all:
 *
 *   Beyer, L., Steiner, A., Pinto, A. S., …, et al. Paligemma: A versatile 3b
 *   vlm for transfer. arXiv preprint arXiv:2407.07726, 2024.
 *   Chen, K.; Long, Y.; and Shang, M. 2026. PIPHEN: Physical Interaction …
 *
 * `isEntryStart` only knows ordinals, so a whole bibliography of this shape
 * splits into zero entries — five of the thirteen papers in the reference
 * library were in exactly this style and contributed no citation edges at all.
 *
 * The signal is deliberately narrow: an author list (`Surname, Initials`) at the
 * start of the line, followed within the line by a 4-digit year or a `;`/`,` list
 * separator. Body prose almost never begins that way, and a wrapped line of a
 * previous entry starts with the continuation of a sentence, not a surname-comma.
 */
export function isUnnumberedEntryStart(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed === '') return false
  // Already handled by the numbered form.
  if (isEntryStart(trimmed)) return false
  // "Surname, X." / "Surname, X. Y." / "Van Der Waals, J." at line start.
  const authorOpen = /^[A-Z][\p{L}'’\-]+(?:\s+[A-Z][\p{L}'’\-]+){0,2},\s+\p{Lu}\./u.test(trimmed)
  if (!authorOpen) return false
  // Require corroboration inside the same line: a year, or a second author's
  // initial group separated by "; " / ", " — this is what separates a real
  // entry head from an author name that happens to begin a sentence.
  return /(?:19|20)\d{2}/.test(trimmed) || /[;,]/.test(trimmed.slice(trimmed.indexOf(',') + 1))
}

/** Strip a leading numbered marker ('[3]', '12.', '7)') from an entry. */
export function stripEntryMarker(raw: string): string {
  // Leading bracket form
  const bracket = /^\s*\[\d{1,3}\]\s*/.exec(raw)
  if (bracket !== null) return raw.slice(bracket[0].length)
  // Leading "12. " / "12) " form
  const dot = /^\s*\d{1,3}([\.\)])\s*/.exec(raw)
  if (dot !== null) return raw.slice(dot[0].length)
  return raw
}

/**
 * Split a references segment into raw entry strings, one per reference.
 *
 * Handles both shapes:
 *   - numbered (`[1] …`, `1. …`, `1) …`) — the original behaviour;
 *   - unnumbered author-year (`Chen, K.; Long, Y. 2026. Title.`) — when the
 *     segment contains no ordinal entry head at all, entry heads are recognised
 *     by `isUnnumberedEntryStart` instead. Choosing the mode per segment (rather
 *     than mixing both) keeps a numbered list from being re-split on surnames.
 *
 * Consecutive lines of one entry are joined (a hanging-indent style entry keeps
 * its wrapped lines). Lines before the first entry head (e.g. a "References"
 * heading that survived slicing) are skipped.
 */
export function splitReferenceEntries(segment: string, limit = 1000): string[] {
  const lines = segment.split('\n')
  // Pick the splitting mode for the WHOLE segment: prefer ordinals when any are
  // present, because a numbered list's entries also contain surnames.
  const numbered = lines.some((line) => isEntryStart(line))
  const isHead = numbered ? isEntryStart : isUnnumberedEntryStart
  const entries: string[] = []
  let current: string[] = []
  let started = false
  let finished = false
  const flush = (): void => {
    if (current.length === 0) return
    entries.push(current.join(' ').replace(/\s+/g, ' ').trim())
    current = []
  }
  for (const line of lines) {
    if (finished) break
    if (isHead(line)) {
      started = true
      flush()
    } else if (!started || line.trim() === '') {
      // Preamble / blank separators never open an entry.
      continue
    }
    if (entries.length >= limit) {
      finished = true
      break
    }
    current.push(line.replace(/^\s+/, ''))
  }
  flush()
  return entries
}

/**
 * Split "Author. Title." at the first period-space whose preceding token is a
 * real word (not a single-letter initial "J. "). Returns '' when no such
 * boundary exists — e.g. "K. Lee. Deep touch." splits at "Lee.", not "K.".
 */
export function splitAtRealSentence(raw: string): { head: string; rest: string } {
  let index = 0
  while (index < raw.length) {
    const dot = raw.indexOf('.', index)
    if (dot < 0) break
    // The period must be followed by whitespace or end-of-string.
    if (dot < raw.length - 1 && !/\s/.test(raw[dot + 1])) {
      index = dot + 1
      continue
    }
    // Compute the length of the token ending at this period.
    let tokenStart = dot - 1
    while (tokenStart >= 0 && /[^\s.]+/.test(raw[tokenStart] ?? '')) {
      // move further back
      tokenStart -= 1
    }
    const tokenLength = dot - (tokenStart + 1)
    if (tokenLength >= 2) {
      return { head: raw.slice(0, dot + 1).trim(), rest: raw.slice(dot + 1).trim() }
    }
    index = dot + 1
  }
  return { head: '', rest: raw.trim() }
}

/** Strip a leading label like "van der Waals, J." author-name seps later. */
function firstField(raw: string): string {
  const split = splitAtRealSentence(raw)
  // A sentence boundary right at the start means the whole string is one
  // sentence; keep it as-is rather than returning an empty head.
  if (split.head === '' || split.rest === '') return raw
  const sentence = split
  return sentence.head.replace(/\.$/, '')
}

/**
 * Best-effort field extraction from one reference raw string:
 *   [n] Authors. "Title." Venue, vol, pp, Year.
 *   [n] Authors, "Title", Venue, Year.                 (quoted title)
 *   [n] Authors. Title. Venue... Year                  (unquoted)
 * The quoted-title heuristic is the most reliable; otherwise the title is the
 * first sentence after the authors.
 */
export function parseReferenceEntry(raw: string, index: number): ReferenceEntry {
  const cleaned = stripEntryMarker(raw).replace(/\s+/g, ' ').trim()
  if (cleaned === '') return { index, raw: cleaned, title: '', authors: '', year: '', venue: '' }

  let title = ''
  let authors = ''
  let year = ''
  let venue = ''

  const yearMatch = /(?:19|20)\d{2}/.exec(cleaned)
  if (yearMatch !== null) year = yearMatch[0]

  // Quoted / parenthesized title: authors before it, venue+year after.
  const quote = /^(.+?)[,.\s]*"([^"]{4,})"[,.\s]*(.*)$/.exec(cleaned)
    ?? /^(.+?)[,.\s]*'([^']{4,})'[,.\s]*(.*)$/.exec(cleaned)
  if (quote !== null) {
    authors = quote[1].replace(/[,.\s]+$/, '').trim()
    title = quote[2].replace(/\.$/, '').trim()
    const tail = quote[3].trim()
    const venueMatch = /^([^.]+?)(?:[,.]|(?:vol|pp|no|edition|thesis)[\s.])/i.exec(tail)
    venue = venueMatch === null || venueMatch[1].trim() === '' ? firstField(tail) : venueMatch[1].trim()
    return { index, raw: cleaned, title, authors, year, venue }
  }

  // Unquoted: "Authors. Title. Venue, vol, pp, Year." — split at the first
  // real sentence boundary so initials ("K. Lee.") do not chop the title
  // early, then anchor on the LAST year to separate venue from title.
  const split = splitAtRealSentence(cleaned)
  if (split.head !== '' && split.rest !== '') {
    authors = split.head.replace(/\.$/, '').trim()
    const rest = split.rest
    const yearMatches = [...rest.matchAll(/(?:19|20)\d{2}(?!\d)/g)]
    const lastYear = yearMatches.pop()
    if (lastYear !== undefined && lastYear.index !== undefined) {
      const beforeYear = rest.slice(0, lastYear.index).trim()
      const titleSplit = splitAtRealSentence(beforeYear)
      if (titleSplit.head !== '' && titleSplit.rest !== '') {
        title = titleSplit.head.replace(/\.$/, '').trim()
        venue = `${titleSplit.rest} ${rest.slice(lastYear.index)}`.replace(/\s+/g, ' ').trim()
      } else {
        title = beforeYear.replace(/\.$/, '').trim()
        venue = rest.slice(lastYear.index).trim()
      }
    } else {
      const titleSplit = splitAtRealSentence(rest)
      if (titleSplit.head !== '' && titleSplit.rest !== '') {
        title = titleSplit.head.replace(/\.$/, '').trim()
        venue = firstField(titleSplit.rest)
      } else {
        title = rest
      }
    }
    return { index, raw: cleaned, title, authors, year, venue }
  }

  return { index, raw: cleaned, title, authors, year, venue }
}

/** A minimal fingerprint for matching a reference against an in-library title. */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** A stable citation key from first author surname + year (or the ordinal). */
export function bibtexKey(entry: ReferenceEntry): string {
  const firstAuthor = entry.authors.split(/[,;]| and\s+/i)[0]?.trim() ?? ''
  const tokens = firstAuthor.split(/\s+/).filter((token) => token !== '')
  let surname = tokens.pop() ?? ''
  // A trailing single-letter token is a given-name initial; use the one before.
  if (surname.length <= 1 && tokens.length > 0) surname = tokens[tokens.length - 1]
  const base = (surname.replace(/[^a-zA-Z]/g, '') || 'ref') + (entry.year !== '' ? entry.year : String(entry.index))
  // The ordinal disambiguates same-surname same-year citations.
  return `${base.toLowerCase()}${entry.index}`
}

/** Escape characters BibTeX fields choke on. */
function bibtexValue(value: string): string {
  return value.replace(/([\\{}])/g, '\\$1').replace(/&/g, '\\&').replace(/#/g, '\\#').trim()
}

/** Build one BibTeX entry (article-shaped) from a parsed reference. */
export function toBibtex(entry: ReferenceEntry, entryType = 'article'): string {
  const key = bibtexKey(entry)
  const fields: string[] = []
  if (entry.authors !== '') fields.push(`author = {${bibtexValue(entry.authors)}}`)
  if (entry.title !== '') fields.push(`title = {${bibtexValue(entry.title)}}`)
  if (entry.venue !== '') fields.push(`journal = {${bibtexValue(entry.venue)}}`)
  if (entry.year !== '') fields.push(`year = {${entry.year}}`)
  return `@${entryType}{${key},\n${fields.map((field) => `  ${field}`).join(',\n')}\n}`
}

/** A search URL that will find the reference online (Scholar query by title). */
export function scholarSearchUrl(title: string): string {
  const params = new URLSearchParams({ q: title })
  return `https://scholar.google.com/scholar?${params.toString()}`
}

/** arXiv id embedded in a reference body, when present ('' otherwise). */
export function arxivIdIn(raw: string): string {
  const id = /(?:abs|pdf)\/(\d{4}\.\d{4,5})\b/.exec(raw) ?? /\barXiv:\s*(\d{4}\.\d{4,5})\b/i.exec(raw)
  return id === null ? '' : id[1]
}

/**
 * Expand a bracket index expression like `[2]`, `[2,5,8]` or `[2-5]` into the
 * set of reference ordinals it selects (null → not a bracket expression).
 * Whitespace around numbers and commas is tolerated; reversed ranges (`[5-2]`)
 * are treated as the same set as `[2-5]`.
 */
export function expandIndexFilter(keyword: string): Set<number> | null {
  const trimmed = keyword.trim()
  const match = /^\[([0-9,\-\s]+)\]$/.exec(trimmed)
  if (match === null) return null
  const out = new Set<number>()
  for (const part of match[1].split(',')) {
    const range = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(part)
    if (range !== null) {
      const lo = Number(range[1])
      const hi = Number(range[2])
      for (let i = Math.min(lo, hi); i <= Math.max(lo, hi); i += 1) out.add(i)
      continue
    }
    const single = /^\s*(\d+)\s*$/.exec(part)
    if (single !== null) out.add(Number(single[1]))
  }
  return out.size > 0 ? out : null
}

/**
 * Match a reference against the live filter: a `[n]` / `[a,b]` / `[a-b]`
 * expression narrows by the entry's ordinal; anything else is a
 * case-insensitive substring over title / authors / venue / year / index / raw.
 */
export function referenceMatchesFilter(entry: ReferenceEntry, keyword: string): boolean {
  if (keyword.trim() === '') return true
  const indexes = expandIndexFilter(keyword)
  if (indexes !== null) return indexes.has(entry.index)
  const needle = keyword.toLowerCase()
  return `${entry.index} ${entry.title} ${entry.authors} ${entry.venue} ${entry.year} ${entry.raw}`.toLowerCase().includes(needle)
}

/**
 * Extract a DOI from a reference body ('' when absent). Tolerates the odd
 * spacing a PDF text layer leaves inside the suffix, e.g.
 * "https://doi.org/10.1109/TRO. 2025.3576970" → "10.1109/TRO.2025.3576970".
 */
export function doiIn(raw: string): string {
  // Prefer an explicit doi.org link. Collapse whitespace in the RAW first so
  // an internal line-wrap in the suffix ("TRO. 2025") is treated as "TRO.2025".
  if (/doi\.org/i.test(raw)) {
    const squeezed = raw.replace(/\s+/g, '')
    const m = /doi\.org\/(10\.\d{4,9}\/\S+)/i.exec(squeezed)
    if (m !== null) {
      const cleaned = m[1].replace(/[.,;)\]}>]+$/, '')
      if (/^10\.\d{4,9}\/\S{3,}$/.test(cleaned)) return cleaned
    }
  }
  // Bare DOI (no doi.org wrapper): up to the first terminator.
  for (const m of raw.matchAll(/10\.\d{4,9}\/\S{3,}/g)) {
    const cleaned = m[0].replace(/[.,;)\]}>]+$/, '')
    if (/^10\.\d{4,9}\/\S{3,}$/.test(cleaned)) return cleaned
  }
  return ''
}

/**
 * Best-effort direct link for a reference: prefer a DOI (wrapped in
 * doi.org), else the first http(s) URL in the body, else ''.
 */
export function entryLink(raw: string): string {
  const doi = doiIn(raw)
  if (doi !== '') return `https://doi.org/${doi}`
  const url = /https?:\/\/[^\s"')]+/.exec(raw)
  return url === null ? '' : url[0]
}
