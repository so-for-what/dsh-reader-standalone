/**
 * Seed papers: turn what the user has already READ in this workspace into a
 * targeting signal for the next search.
 *
 * The library says more about a reader's direction than any query they could
 * type, and it costs nothing to use — the titles come from files already on disk.
 * Two consumers: the host appends them to the recall phrases (so a sub-topic the
 * user actually studies cannot be missed) and hands them to the ranker as
 * reference work (so “similar to what I read” beats “mentions my keywords”).
 *
 * Pure over strings/records, so the selection rule is unit-testable.
 * @module dsh-reader/core/seeds
 */

import type { ReaderReadStatus } from './types.ts'

/** Hard cap on how many seeds one search may carry. */
export const MAX_SEED_TITLES = 3

/** One candidate seed: a paper the user has opened or finished. */
export interface SeedPaper {
  /** Library-relative path. */
  rel: string
  /** Title derived from the file name (paper-inbox convention). */
  title: string
  status: ReaderReadStatus
  starred: boolean
  updatedAt: number
}

/** The slice of a progress record that seeding needs. */
export interface SeedProgress {
  status: ReaderReadStatus
  starred?: boolean
  updatedAt?: number
}

/**
 * A readable title from a library file name.
 *
 * Files follow the paper-inbox convention (`short-title-2607.12345v1.pdf`), so
 * the arXiv id tail is stripped and separators become spaces. A name that is
 * only an id keeps its id rather than degrading to an empty string.
 */
export function titleFromFileName(name: string): string {
  const base = (name.split('/').pop() ?? name).replace(/\.(pdf|md)$/i, '')
  const withoutId = base
    .replace(/[-\s]*\d{4}\.\d{4,5}(v\d+)?$/i, '')
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return withoutId !== '' ? withoutId : base.trim()
}

/**
 * The papers whose titles deserve to seed a search: the ones the user is reading
 * or has finished (the same “read” rule the knowledge base uses), most recently
 * touched first.
 *
 * A starred-but-unread paper does NOT qualify — a bookmark is not evidence that
 * the direction was studied, and seeding from it would just re-search whatever
 * looked interesting once.
 */
export function selectSeeds(
  items: Record<string, SeedProgress>,
  limit = MAX_SEED_TITLES,
): SeedPaper[] {
  return Object.entries(items)
    .filter(([, progress]) => progress.status === 'reading' || progress.status === 'done')
    .map(([rel, progress]) => ({
      rel,
      title: titleFromFileName(rel),
      status: progress.status,
      starred: progress.starred === true,
      updatedAt: typeof progress.updatedAt === 'number' ? progress.updatedAt : 0,
    }))
    .filter((seed) => seed.title !== '')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, Math.max(0, limit))
}

/**
 * Sanitize seed titles arriving from a request.
 *
 * Untrusted input: only non-empty strings survive, trimmed and de-duplicated
 * case-insensitively, capped at `limit`. An over-long entry is dropped rather
 * than truncated — a 5000-character “title” is not a paper title.
 */
export function normalizeSeedTitles(raw: unknown, limit = MAX_SEED_TITLES): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const title = item.trim().replace(/\s+/g, ' ')
    if (title === '' || title.length > 300) continue
    const key = title.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(title)
    if (out.length >= Math.max(0, limit)) break
  }
  return out
}
