/**
 * Reading statistics: pure client-side aggregation over the library file list
 * and the per-workspace progress store — no host endpoint needed. Computes
 * library scale, read-progress distribution, recent activity (by progress
 * write time), total annotations (per-PDF counts fed in by the caller, which
 * may arrive async) and a topic distribution approximated by top-level
 * directories.
 * @module dsh-reader/client/stats
 */

import type { ReaderProgress } from '../core/types.ts'
import type { ReadtimeRecord } from '../core/readtime.ts'
import { dayKey } from '../core/readtime.ts'
import type { OverviewFile } from './notes-overview.ts'

const DAY_MS = 86_400_000

/** One annotation count per PDF rel (counts may arrive asynchronously). */
export type AnnotationCountMap = Record<string, number>

/** The aggregated numbers one stats panel shows. */
export interface LibraryStats {
  pdfCount: number
  noteCount: number
  dirCount: number
  readDone: number
  readReading: number
  readTodo: number
  starred: number
  readRecent7d: number
  readRecent30d: number
  annotations: number
  /** Topic distribution: top-level directories by PDF count, best first. */
  topDirs: Array<{ dir: string; count: number }>
}

/** The first path segment of a rel path ('' when at the root). */
export function topDirOf(rel: string): string {
  const index = rel.indexOf('/')
  return index > 0 ? rel.slice(0, index) : ''
}

/** Readable files read in the last 7 / 30 days, judged by real reading time. */
export function recentByReadtime(records: Readonly<Record<string, ReadtimeRecord>>, nowMs: number): { readRecent7d: number; readRecent30d: number } {
  const today = dayKey(nowMs)
  const day7 = dayKey(nowMs - 7 * DAY_MS)
  const day30 = dayKey(nowMs - 30 * DAY_MS)
  let recent7 = 0
  let recent30 = 0
  for (const record of Object.values(records)) {
    let seven = false
    let thirty = false
    for (const [date, ms] of Object.entries(record.days)) {
      if (ms <= 0) continue
      if (date > today) continue
      if (date >= day30) {
        thirty = true
        if (date >= day7) seven = true
      }
    }
    // "Read within 30 days" includes the ones read within 7 — the two numbers
    // nest (30d ≥ 7d), matching how the panel presents them.
    if (seven) recent7 += 1
    if (thirty) recent30 += 1
  }
  return { readRecent7d: recent7, readRecent30d: recent30 }
}

/** Aggregated reading statistics over the whole library. */
export function computeStats(
  files: readonly OverviewFile[],
  progresses: Record<string, ReaderProgress>,
  annotations: AnnotationCountMap,
  readtimes: Record<string, ReadtimeRecord> = {},
): LibraryStats {
  const pdfs = files.filter((f) => /\.pdf$/i.test(f.name))
  const notes = files.filter((f) => /\.md$/i.test(f.name))
  const now = Date.now()

  let readDone = 0
  let readReading = 0
  let readTodo = 0
  let starred = 0
  for (const file of pdfs) {
    const progress = progresses[file.rel]
    const status = progress?.status ?? 'todo'
    if (status === 'done') readDone += 1
    else if (status === 'reading') readReading += 1
    else readTodo += 1
    if (progress?.starred === true) starred += 1
  }

  // "Read recently" is judged by actual reading time, not by the last store
  // write: toggling a star or a status used to count as "read N days ago".
  const { readRecent7d, readRecent30d } = recentByReadtime(readtimes, now)

  const dirCounts = new Map<string, number>()
  for (const file of pdfs) {
    const dir = topDirOf(file.rel)
    dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1)
  }
  const topDirs = [...dirCounts.entries()]
    .map(([dir, count]) => ({ dir: dir === '' ? '(根目录)' : dir, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6)

  const annotationsTotal = Object.values(annotations).reduce((sum, count) => sum + count, 0)

  return {
    pdfCount: pdfs.length,
    noteCount: notes.length,
    dirCount: dirCounts.size,
    readDone,
    readReading,
    readTodo,
    starred,
    readRecent7d,
    readRecent30d,
    annotations: annotationsTotal,
    topDirs,
  }
}
