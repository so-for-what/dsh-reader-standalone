/**
 * Tests for the reading-time pipeline: the core aggregation (today / week /
 * month / year / total from per-day buckets, local-time calendar math), the
 * host persist service (append + merge + validation), and the client tracker
 * (the confirmed policy: only active+visible dwell counts, attributed to the
 * open document; switching documents does not lose time, collect resets).
 * @module dsh-reader/tests/readtime
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  aggregateReadtime,
  dayKey,
  mergeReadtime,
  recentDaySeries,
  startOfMonthMs,
  startOfWeekMs,
  startOfYearMs,
  type ReadtimeRecord,
} from '../src/core/readtime.ts'
import { ReadtimeService } from '../src/host/readtime.ts'
import { createReadtimeTracker, roundSeconds } from '../src/client/reading-time.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

/** A local noon timestamp (tz-consistent dayKey math). */
const nowMs = new Date(2024, 2, 1, 12, 0, 0).getTime() // local 2024-03-01 noon

function record(rel: string, days: Record<string, number>): ReadtimeRecord {
  return { rel, days, updatedAt: nowMs }
}

const RECORDS: Record<string, ReadtimeRecord> = {
  'a.pdf': record('a.pdf', { '2024-03-01': 60_000, '2024-02-27': 120_000, '2023-12-31': 100_000 }),
  'b.pdf': record('b.pdf', { '2024-03-01': 30_000 }),
}

describe('core readtime (day buckets / aggregation)', () => {
  it('derives a local day key', () => {
    expect(dayKey(new Date(2024, 2, 1, 23, 59).getTime())).toBe('2024-03-01')
    expect(dayKey(new Date(2024, 0, 5).getTime())).toBe('2024-01-05')
  })

  it('computes Monday / month / year starts in local time', () => {
    // 2024-03-01 is a Friday → week starts Monday 2024-02-26.
    expect(dayKey(startOfWeekMs(nowMs))).toBe('2024-02-26')
    expect(dayKey(startOfMonthMs(nowMs))).toBe('2024-03-01')
    expect(dayKey(startOfYearMs(nowMs))).toBe('2024-01-01')
  })

  it('merges milliseconds into one day bucket without touching others', () => {
    const merged = mergeReadtime(RECORDS, 'a.pdf', '2024-03-01', 15_000, nowMs)
    expect(merged.days['2024-03-01']).toBe(75_000)
    expect(merged.days['2024-02-27']).toBe(120_000)
  })

  it('aggregates today / week / month / year / total', () => {
    const agg = aggregateReadtime(RECORDS, nowMs)
    expect(agg.todayMs).toBe(90_000)
    expect(agg.weekMs).toBe(210_000) // today + 02-27 (within Mon 02-26..Sun 03-03)
    expect(agg.monthMs).toBe(90_000)
    expect(agg.yearMs).toBe(210_000) // excludes the 2023 bucket
    expect(agg.totalMs).toBe(310_000)
  })

  it('produces a rolling recent-day series including zeros', () => {
    const series = recentDaySeries(RECORDS, nowMs, 3)
    expect(series).toHaveLength(3)
    expect(series[2]).toEqual({ date: '2024-03-01', ms: 90_000 })
    expect(series[0]).toEqual({ date: '2024-02-28', ms: 0 })
  })
})

describe('client tracker (the confirmed policy)', () => {
  it('counts only while active and visible, attributed to the open doc', () => {
    const tracker = createReadtimeTracker()
    tracker.setRel('a.pdf', 0)
    tracker.setActive(true, 0)
    tracker.setActive(false, 5_000) // lost focus at +5s → 5s counted
    const inactive = tracker.collect(6_000)
    expect(inactive['a.pdf']).toBe(5_000)
    // While inactive, no time accrues.
    tracker.setActive(false, 10_000)
    tracker.tick(20_000)
    expect(tracker.collect(20_000)).toEqual({})
  })

  it('keeps the clock running across page turns (same doc keeps accruing)', () => {
    const tracker = createReadtimeTracker()
    tracker.setRel('a.pdf', 0)
    tracker.setActive(true, 0)
    tracker.tick(2_000)
    // The caller reports the same document again — attrition must not restart.
    tracker.setRel('a.pdf', 3_000)
    expect(tracker.collect(4_000)).toEqual({ 'a.pdf': 4_000 })
  })

  it('attributes time to the current document on switch and keeps both', () => {
    const tracker = createReadtimeTracker()
    tracker.setRel('a.pdf', 0)
    tracker.setActive(true, 0)
    tracker.setRel('b.pdf', 30_000) // a.pdf gets 30s
    tracker.setActive(false, 35_000) // b.pdf gets 5s
    const accrued = tracker.collect(35_000)
    expect(accrued['a.pdf']).toBe(30_000)
    expect(accrued['b.pdf']).toBe(5_000)
  })

  it('collect resets the buckets so nothing is double-sent', () => {
    const tracker = createReadtimeTracker()
    tracker.setRel('a.pdf', 0)
    tracker.setActive(true, 0)
    tracker.collect(10_000)
    expect(tracker.collect(10_000)).toEqual({})
  })

  it('does not accrue before setRel (the reader integration contract)', () => {
    // ReaderView wires the tracker up in this order: setRel(open doc) then
    // setActive/ticks. A tracker that is only activated but never attributed
    // to a document accumulates nothing — the "stats never count" bug was a
    // forgotten setRel on the integration side, so this negative case pins the
    // contract that accrual requires an attributed rel.
    const tracker = createReadtimeTracker()
    tracker.setActive(true, 0)
    tracker.tick(15_000)
    expect(tracker.collect(15_000)).toEqual({})
    // Once attributed, the same interval counts.
    tracker.setRel('a.pdf', 15_000)
    tracker.setActive(true, 15_000)
    tracker.tick(30_000)
    expect(tracker.collect(30_000)).toEqual({ 'a.pdf': 15_000 })
  })

  it('rounds to whole seconds for persistence', () => {
    expect(roundSeconds(4_567)).toBe(5_000)
    expect(roundSeconds(1_000)).toBe(1_000)
  })
})

describe('ReadtimeService (host, persists per workspace)', () => {
  let cwd: string
  let service: ReadtimeService

  beforeAll(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-readtime-'))
    await fs.mkdir(path.join(cwd, 'library'), { recursive: true })
    const gate: WorkspaceGate = async (c) => ({ ok: true, canonical: await fs.realpath(c) })
    service = new ReadtimeService(gate)
  })

  afterAll(async () => {
    await fs.rm(cwd, { recursive: true, force: true })
  })

  it('starts empty', async () => {
    expect(await service.list(cwd)).toEqual({})
  })

  it('appends and merges per-day buckets', async () => {
    await service.add(cwd, 'a.pdf', '2024-03-01', 60_000)
    await service.add(cwd, 'a.pdf', '2024-03-01', 15_000)
    const records = await service.list(cwd)
    expect(records['a.pdf']?.days['2024-03-01']).toBe(75_000)
  })

  it('rejects malformed dates, negative amounts and empty rels', async () => {
    expect(await service.add(cwd, 'a.pdf', 'not-a-date', 1000)).toBeNull()
    expect(await service.add(cwd, 'a.pdf', '2024-03-01', -5)).toBeNull()
    expect(await service.add(cwd, '', '2024-03-01', 1000)).toBeNull()
    expect(await service.add(cwd, 'a.pdf', '2024-03-1', 1000)).toBeNull()
  })

  it('drops a record whose file was deleted (no ghost minutes in stats)', async () => {
    await fs.mkdir(path.join(cwd, 'library/papers'), { recursive: true })
    await fs.writeFile(path.join(cwd, 'library/papers/gone.pdf'), 'x')
    await service.add(cwd, 'papers/gone.pdf', '2024-03-01', 30_000)
    expect(Object.keys(await service.list(cwd))).toContain('papers/gone.pdf')

    await fs.rm(path.join(cwd, 'library/papers/gone.pdf'))
    await service.observer().changed(cwd, ['papers/gone.pdf'])

    expect((await service.list(cwd))['papers/gone.pdf']).toBeUndefined()
  })

  it('migrates the accumulated time to the new path when the file moved', async () => {
    await fs.mkdir(path.join(cwd, 'library/正式'), { recursive: true })
    await fs.mkdir(path.join(cwd, 'library/tmp'), { recursive: true })
    await fs.writeFile(path.join(cwd, 'library/tmp/moving.pdf'), 'y')
    await service.add(cwd, 'tmp/moving.pdf', '2024-03-01', 45_000)

    await fs.rename(path.join(cwd, 'library/tmp/moving.pdf'), path.join(cwd, 'library/正式/moving.pdf'))
    await service.observer().changed(cwd, ['tmp/moving.pdf', '正式/moving.pdf'])

    const after = await service.list(cwd)
    expect(after['tmp/moving.pdf']).toBeUndefined()
    expect(after['正式/moving.pdf']?.days['2024-03-01']).toBe(45_000)
  })
})
