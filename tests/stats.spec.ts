/**
 * Reading-statistics aggregation tests: progress-distribution counting,
 * recent activity windows (real reading time, not store writes), annotation
 * totals, and topic distribution.
 * @module dsh-reader/tests/stats
 */

import { describe, expect, it } from 'vitest'
import { computeStats, recentByReadtime, topDirOf } from '../src/client/stats.ts'
import type { ReaderProgress } from '../src/core/types.ts'
import type { ReadtimeRecord } from '../src/core/readtime.ts'
import { dayKey } from '../src/core/readtime.ts'

const DAY_MS = 86_400_000

function progress(rel: string, patch: Partial<ReaderProgress>): Record<string, ReaderProgress> {
  return { [rel]: { rel, status: 'todo', starred: false, page: 0, updatedAt: 0, ...patch } }
}

/** A readtime record with one day bucket `daysAgo` days before `now`. */
function readtime(rel: string, daysAgo: number, now: number): Record<string, ReadtimeRecord> {
  const day = dayKey(now - daysAgo * DAY_MS)
  return { [rel]: { rel, days: { [day]: 600_000 }, updatedAt: now } }
}

describe('reading statistics', () => {
  it('counts scale, progress distribution, stars and recent activity', () => {
    const files = [
      { rel: '正式/A/A.pdf', name: 'A.pdf' },
      { rel: '正式/B/B.pdf', name: 'B.pdf' },
      { rel: '正式/C/C.pdf', name: 'C.pdf' },
      { rel: '正式/A/A.summary.md', name: 'A.summary.md' },
      { rel: 'notes/reading-notes.md', name: 'reading-notes.md' },
    ]
    const now = Date.now()
    const progresses = {
      ...progress('正式/A/A.pdf', { status: 'done', starred: true, updatedAt: now - 2 * DAY_MS }),
      ...progress('正式/B/B.pdf', { status: 'reading', updatedAt: now - 20 * DAY_MS }),
      ...progress('正式/C/C.pdf', { status: 'todo', updatedAt: 0 }),
    }
    // A was actually read 2 days ago; B's progress write is 20 days old but its
    // real reading time is 10 days ago — both count within 30 days, and the
    // readtime-based windows no longer conflate store writes with reads.
    const readtimes = {
      ...readtime('正式/A/A.pdf', 2, now),
      ...readtime('正式/B/B.pdf', 10, now),
    }
    const stats = computeStats(files, progresses, { '正式/A/A.pdf': 3, '正式/C/C.pdf': 1 }, readtimes)
    expect(stats.pdfCount).toBe(3)
    expect(stats.noteCount).toBe(2)
    // Only directories containing papers count as topics (notes/ has none).
    expect(stats.dirCount).toBe(1)
    expect(stats.readDone).toBe(1)
    expect(stats.readReading).toBe(1)
    expect(stats.readTodo).toBe(1)
    expect(stats.starred).toBe(1)
    expect(stats.readRecent7d).toBe(1) // only A read within 7 days
    expect(stats.readRecent30d).toBe(2) // A + B read within 30 days
    expect(stats.annotations).toBe(4)
  })

  it('judges recent reads by reading time, never by progress writes', () => {
    const now = Date.now()
    // A star toggle yesterday (progress write) is NOT a read.
    const progresses = progress('正式/A/A.pdf', { starred: true, updatedAt: now - DAY_MS })
    expect(recentByReadtime({}, now)).toEqual({ readRecent7d: 0, readRecent30d: 0 })
    // Real time yesterday IS a read within both windows.
    const records = readtime('正式/A/A.pdf', 1, now)
    expect(recentByReadtime(records, now)).toEqual({ readRecent7d: 1, readRecent30d: 1 })
    // 40 days ago is outside both.
    const old = readtime('正式/B/B.pdf', 40, now)
    expect(recentByReadtime(old, now)).toEqual({ readRecent7d: 0, readRecent30d: 0 })
    void progresses
  })

  it('7d and 30d windows nest (30d includes the 7d readers)', () => {
    const now = Date.now()
    const records = {
      ...readtime('正式/A/A.pdf', 3, now), // inside 7d → counted in both
      ...readtime('正式/B/B.pdf', 10, now), // inside 30d only
    }
    const result = recentByReadtime(records, now)
    expect(result.readRecent7d).toBe(1)
    expect(result.readRecent30d).toBe(2) // A + B
  })

  it('builds a topic distribution from top-level directories', () => {
    const files = [
      { rel: '正式/A/a.pdf', name: 'a.pdf' },
      { rel: '正式/B/b.pdf', name: 'b.pdf' },
      { rel: '正式/B/c.pdf', name: 'c.pdf' },
      { rel: 'tmp/t.pdf', name: 't.pdf' },
      { rel: 'root.pdf', name: 'root.pdf' },
    ]
    const stats = computeStats(files, {}, {})
    expect(stats.topDirs.slice(0, 1)).toEqual([{ dir: '正式', count: 3 }])
    expect(stats.topDirs.find((d) => d.dir === 'tmp')?.count).toBe(1)
    expect(stats.topDirs.find((d) => d.dir === '(根目录)')?.count).toBe(1)
  })

  it('handles an empty library', () => {
    const stats = computeStats([], {}, {})
    expect(stats.pdfCount).toBe(0)
    expect(stats.readDone).toBe(0)
    expect(stats.readRecent7d).toBe(0)
    expect(stats.topDirs).toEqual([])
  })

  it('topDirOf returns the first path segment (or root)', () => {
    expect(topDirOf('正式/A/A.pdf')).toBe('正式')
    expect(topDirOf('plain.pdf')).toBe('')
  })
})
