/**
 * Citation-graph pure helpers (shared): match each library paper's reference
 * list against the other in-library papers' titles (no external API — the
 * ["who cites whom"] data comes straight from the PDF reference text), and lay
 * the resulting graph out on a circle for the SVG panel.
 *
 * Titles come from FILE NAMES (paper-inbox convention:
 * `force-guided-tactile-world-model-2606.11184v1.pdf`), while references print
 * the human title. `citeTitleFingerprint` bridges the two — it drops the arXiv
 * id tail a file name carries but a citation never does, then applies
 * `normalizeTitle`. Matching also accepts a long-enough title PREFIX, because
 * the paper-inbox name truncates long titles. Both corrections are needed: with
 * only the old containment test, every edge of a paper-inbox library was
 * silently dropped (the panel showed N nodes and 0 edges).
 *
 * Everything here is pure — unit-testable.
 * @module dsh-reader/core/citations
 */

import { normalizeTitle } from './references.ts'

/** One paper in the citation graph. */
export interface CitePaper {
  /** Library rel path of the PDF. */
  rel: string
  /** Display title (basename without extension). */
  title: string
}

/** Raw reference strings of one paper (the extracted reference list). */
export interface CitePaperRefs {
  paper: CitePaper
  refs: string[]
}

/** One directed citation edge: `source` cites `target`. */
export interface CiteEdge {
  source: string
  target: string
  /** Reason snippet for the UI tooltip (the matching reference text). */
  via?: string
}

/** The whole-graph shape the panel renders. */
export interface CiteGraph {
  papers: CitePaper[]
  edges: CiteEdge[]
}

/** Minimum normalized title length before a match counts (reject noise). */
const MIN_MATCH_LEN = 8

/**
 * Minimum characters a *title prefix* must cover before it counts as a match.
 *
 * Titles here come from paper-inbox file names, which truncate long titles
 * (`learning-physical-interaction-a-survey-of-2608.07558v1`), so the
 * fingerprint can be a strict prefix of the title printed in the reference.
 * A short floor keeps a generic two-word title from matching half the
 * bibliography.
 */
const MIN_PREFIX_LEN = 24

/** Minimum words in a matched title prefix (same guard, word-count side). */
const MIN_PREFIX_TOKENS = 3

/** arXiv-id tail of a paper-inbox file name: "…-2606.11184v1". */
const ARXIV_TAIL = /[-_\s]*\d{4}\.\d{4,5}(?:v\d+)?$/i

/**
 * The fingerprint used to match a library paper against citation strings.
 *
 * Two normalizations on top of `normalizeTitle`: the paper-inbox arXiv id tail
 * is dropped (a reference prints "arXiv 2026", never "2606.11184v1"), and the
 * remaining punctuation/hyphen noise is folded to spaces.
 *
 * Without the id strip the file-name title can *never* be contained in a real
 * reference — which is exactly why every edge of a paper-inbox library came out
 * empty (the id sits at the end of the file name, so the containment test could
 * not hold at either end).
 */
export function citeTitleFingerprint(title: string): string {
  return normalizeTitle(title.replace(ARXIV_TAIL, ''))
}

/** Whether a reference block appears to cite a given paper title. */
export function referenceCitesPaper(reference: string, title: string): boolean {
  const ref = normalizeTitle(reference)
  const paper = citeTitleFingerprint(title)
  if (ref === '' || paper === '') return false
  if (paper.length < MIN_MATCH_LEN) return false
  // The whole title appears in the reference: punctuation-only differences
  // have already been folded away by the two normalizations.
  if (ref.includes(paper)) return true
  // A reference whose text layer truncated mid-title is itself a sizeable chunk
  // of the title — accept it only past the same length floor, so a two-word
  // fragment cannot claim a long title.
  if (ref.length >= MIN_PREFIX_LEN && paper.includes(ref)) return true
  // Fall back to shorter prefixes of the title, for the truncated file-name
  // case (the reference continues past the words the file name kept).
  const tokens = paper.split(' ')
  for (let count = tokens.length - 1; count >= MIN_PREFIX_TOKENS; count -= 1) {
    const prefix = tokens.slice(0, count).join(' ')
    // Prefixes only shrink, so once this one is too short none of the rest can
    // clear the floor either.
    if (prefix.length < MIN_PREFIX_LEN) break
    if (ref.includes(prefix)) return true
  }
  return false
}

/**
 * Build the citation graph: an edge source→target for every paper whose
 * reference list cites another in-library paper's title. The `via` snippet is
 * the matching reference text (trimmed) for the tooltip.
 */
export function buildCitationGraph(papersWithRefs: readonly CitePaperRefs[]): CiteGraph {
  // Group by the same fingerprint used for matching, so two file names that
  // differ only by their arXiv id tail are recognised as the same title.
  const byTitle = new Map<string, CitePaper[]>()
  for (const { paper } of papersWithRefs) {
    const key = citeTitleFingerprint(paper.title)
    const list = byTitle.get(key)
    if (list === undefined) byTitle.set(key, [paper])
    else list.push(paper)
  }
  const edges: CiteEdge[] = []
  for (const { paper, refs } of papersWithRefs) {
    for (const reference of refs) {
      const refNorm = normalizeTitle(reference)
      if (refNorm === '') continue
      for (const targets of byTitle.values()) {
        if (targets.length === 1 && targets[0]?.rel === paper.rel) continue
        for (const target of targets) {
          if (target.rel === paper.rel) continue
          if (referenceCitesPaper(reference, target.title)) {
            edges.push({ source: paper.rel, target: target.rel, via: reference.slice(0, 120) })
          }
        }
      }
    }
  }
  const seen = new Set<string>()
  const unique = edges.filter((edge) => {
    const key = `${edge.source}\u0000${edge.target}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { papers: papersWithRefs.map((item) => item.paper), edges: unique }
}

/** One laid-out node (circle position + paper). */
export interface CiteLayoutNode {
  paper: CitePaper
  angle: number
  x: number
  y: number
}

/**
 * Lay paper nodes on a circle (radius `r`, centered at `cx,cy`), starting at
 * -90° (top) going clockwise. Deterministic and pure for tests.
 */
export function layoutCircle(
  papers: readonly CitePaper[],
  cx: number,
  cy: number,
  r: number,
): CiteLayoutNode[] {
  const out: CiteLayoutNode[] = []
  for (let index = 0; index < papers.length; index += 1) {
    const angle = -Math.PI / 2 + (2 * Math.PI * index) / Math.max(papers.length, 1)
    out.push({
      paper: papers[index]!,
      angle,
      x: cx + r * Math.cos(angle),
      y: cy + r * Math.sin(angle),
    })
  }
  return out
}

/** Quick per-paper stats for the panel header. */
export function citeStats(graph: CiteGraph): { nodes: number; edges: number; citing: number } {
  const sources = new Set(graph.edges.map((edge) => edge.source))
  return { nodes: graph.papers.length, edges: graph.edges.length, citing: sources.size }
}

// ─── reverse (“cited-by”) helpers ───────────────────────────────────────────
//
// The citation graph is directional: `edge.source` cites `edge.target`. The
// “who cited this paper” view is exactly the reverse edges of one target. For
// in-library papers this is free — every citing paper's PDF is already on
// disk, so its reference to the target appears as a reverse edge of the same
// graph the citation panel builds. For the open web the same viewer queries
// OpenAlex (free, no API key) by title, returns the citing works, and lets the
// user open / seed “find papers” on any of them.

/** One inbound citation of a paper from the library's own graph. */
export interface CitedByLibraryItem {
  /** The in-library PDF that cites the target. */
  rel: string
  /** Display title of the citing paper. */
  title: string
  /** The matching reference snippet (for the tooltip / context). */
  via?: string
}

/**
 * Reverse-derived “cited-by” list of one target paper from the whole-library
 * graph: every edge whose `target` is the given rel, with its source resolved
 * to a paper. Deterministic order (respects the graph's edge order, deduped).
 */
export function citedByFromGraph(graph: CiteGraph, rel: string): CitedByLibraryItem[] {
  const titleByRel = new Map(graph.papers.map((paper) => [paper.rel, paper.title]))
  const seen = new Set<string>()
  const out: CitedByLibraryItem[] = []
  for (const edge of graph.edges) {
    if (edge.target !== rel) continue
    if (seen.has(edge.source)) continue
    seen.add(edge.source)
    out.push({
      rel: edge.source,
      title: titleByRel.get(edge.source) ?? edge.source,
      via: edge.via,
    })
  }
  return out
}

/** One citing article from the open web (OpenAlex). */
export interface CitedByOnlineItem {
  /** OpenAlex work id (the raw `openalex.org/W…` url is kept separately). */
  openalexId: string
  title: string
  /** Publication year ('' when unknown). */
  year: string
  /** How many works cite this citing paper ('' when unknown). */
  citedByCount: string
  /** Best-effort DOI → doi.org link ('' when none). */
  doi: string
  /** OpenAlex work page URL. */
  url: string
}

/** OpenAlex work-lookup endpoint parameter kept in one place. */
const OPENALEX_WORKS = 'https://api.openalex.org/works'

/** Build the OpenAlex title-search URL (works/works) for locating a work. */
export function openAlexWorkSearchUrl(title: string): string {
  const url = new URL(OPENALEX_WORKS)
  url.searchParams.set('search', title.trim())
  url.searchParams.set('per-page', '1')
  url.searchParams.set('select', 'id,title,doi,cited_by_count,publication_year')
  return url.toString()
}

/** Build the OpenAlex cited-by URL (who cites the given OpenAlex work id). */
export function openAlexCitedByUrl(workId: string, perPage = 50): string {
  const url = new URL(OPENALEX_WORKS)
  url.searchParams.set('filter', `cites:${workId}`)
  url.searchParams.set('per-page', String(perPage))
  url.searchParams.set('sort', 'cited_by_count:desc')
  url.searchParams.set('select', 'id,title,doi,cited_by_count,publication_year')
  return url.toString()
}

/** Extract the OpenAlex work id (the final `W…` token of its url). */
function openalexWorkId(url: unknown): string {
  if (typeof url !== 'string') return ''
  const match = /(?:openalex\.org\/works\/|openalex\.org\/)(W\d+)$/.exec(url)
  return match === null ? '' : match[1]
}

/** Best-effort doi.org link from a work's DOI field. */
function openalexDoi(doi: unknown): string {
  if (typeof doi !== 'string' || !doi.startsWith('https://doi.org/')) return ''
  return doi
}

/** Coerce one OpenAlex work result into a CitedByOnlineItem. */
export function parseOpenAlexWork(raw: unknown): CitedByOnlineItem {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  return {
    openalexId: openalexWorkId(record.id),
    title: typeof record.title === 'string' ? record.title : '',
    year: typeof record.publication_year === 'number' ? String(record.publication_year) : '',
    citedByCount: typeof record.cited_by_count === 'number' ? String(record.cited_by_count) : '',
    doi: openalexDoi(record.doi),
    url: typeof record.id === 'string' ? record.id : '',
  }
}

/** Parse an OpenAlex works JSON payload into a list of citing articles. */
export function parseOpenAlexCitedBy(json: unknown): CitedByOnlineItem[] {
  const payload = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
  if (!Array.isArray(payload.results)) return []
  return payload.results.map(parseOpenAlexWork).filter((item) => item.title !== '')
}

/**
 * Locate a work on OpenAlex by searching its title: returns the top hit when
 * its normalized title is contained in (or contains a long-enough prefix of)
 * the query — a confidence check so a wrong top-1 never masquerades as the
 * paper. Returns null when nothing plausibly matches.
 */
export function matchOpenAlexWork(json: unknown, query: string): CitedByOnlineItem | null {
  const payload = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
  if (!Array.isArray(payload.results) || payload.results.length === 0) return null
  const top = parseOpenAlexWork(payload.results[0])
  if (top.title === '') return null
  const a = normalizeTitle(query)
  const b = normalizeTitle(top.title)
  if (a === '' || b === '') return null
  const long = Math.max(a.length, b.length)
  if (a.includes(b) || b.includes(a) || (long >= MIN_MATCH_LEN && (a.startsWith(b.slice(0, MIN_MATCH_LEN)) || b.startsWith(a.slice(0, MIN_MATCH_LEN))))) {
    return top
  }
  return null
}
