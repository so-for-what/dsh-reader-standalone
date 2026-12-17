/**
 * library-match: tell which recommender candidates the workspace already owns.
 *
 * The library follows the paper-inbox naming convention, so an arXiv id usually
 * lives in the file name (`gelstereo-tip-2607.12345v1.pdf`) while a hand-filed
 * paper only has a title. Two fingerprints are therefore checked — the id first
 * (exact), the normalized title second (what catches a renamed or archived PDF).
 *
 * Pure over strings so the matching rules are unit-testable without a library.
 * @module dsh-reader/core/library-match
 */

import { normalizeTitle } from './references.ts'

/** One PDF already present in the workspace's library. */
export interface LibraryPaper {
  /** Path relative to the library root (what the reader opens). */
  rel: string
  /** File name without its extension — the title fingerprint. */
  title: string
}

/** The minimum a record needs for matching (a ranked record also qualifies). */
export interface MatchablePaper {
  id: string
  title: string
}

/**
 * Shortest normalized title that may be matched.
 *
 * Below this, "a survey" or "tactile sensing" would match half the library;
 * 18 characters is roughly a two-word technical title.
 */
export const MIN_MATCH_TITLE = 18

/** The versionless arXiv id inside a candidate id or file name ('' when none). */
export function arxivIdOf(value: string): string {
  const match = /(\d{4}\.\d{4,5})/.exec(value)
  return match === null ? '' : match[1]!
}

/**
 * Map each candidate to the library path that already holds it.
 *
 * A candidate matches when its arXiv id appears in some file name, or when the
 * two normalized titles contain each other. Unmatched candidates are simply
 * absent from the map.
 */
export function matchCandidatesToLibrary(
  candidates: readonly MatchablePaper[],
  papers: readonly LibraryPaper[],
): Map<string, string> {
  const out = new Map<string, string>()
  if (papers.length === 0) return out
  const byId = new Map<string, string>()
  const byTitle: Array<{ normalized: string; rel: string }> = []
  for (const paper of papers) {
    const id = arxivIdOf(paper.title)
    if (id !== '' && !byId.has(id)) byId.set(id, paper.rel)
    const normalized = normalizeTitle(paper.title)
    if (normalized.length >= MIN_MATCH_TITLE) byTitle.push({ normalized, rel: paper.rel })
  }
  for (const candidate of candidates) {
    const id = arxivIdOf(candidate.id)
    if (id !== '') {
      const hit = byId.get(id)
      if (hit !== undefined) {
        out.set(candidate.id, hit)
        continue
      }
    }
    const normalized = normalizeTitle(candidate.title)
    if (normalized.length < MIN_MATCH_TITLE) continue
    const hit = byTitle.find((paper) => paper.normalized.includes(normalized) || normalized.includes(paper.normalized))
    if (hit !== undefined) out.set(candidate.id, hit.rel)
  }
  return out
}

/** The library path already holding `candidate`, or '' when it is new. */
export function libraryPathFor(
  candidate: MatchablePaper,
  papers: readonly LibraryPaper[],
): string {
  return matchCandidatesToLibrary([candidate], papers).get(candidate.id) ?? ''
}
