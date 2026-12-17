/**
 * Reading-time pure helpers (shared). Time is recorded per workspace (host
 * store) as per-file, per-calendar-day buckets. The chosen policy (confirmed
 * with the user): only "active visible" dwell counts — the reader view is open
 * AND the window has focus; page turns do not restart the clock and every
 * interaction within the reader counts as reading; the time attributes to the
 * currently open document (dialogs still belong to it). Aggregation turns the
 * day buckets into 今天 / 本周 / 本月 / 今年 / 累计 minutes. All pure — the
 * local-time calendar math is unit-testable without a DOM.
 * @module dsh-reader/core/readtime
 */

/** Per-file reading-time records of one workspace. */
export interface ReadtimeRecord {
  /** Library rel path. */
  rel: string
  /** Calendar-day buckets: 'YYYY-MM-DD' → active reading ms. */
  days: Record<string, number>
  /** Epoch ms of the last write. */
  updatedAt: number
}

/** The persisted per-workspace readtime file. */
export interface ReadtimeFile {
  records: Record<string, ReadtimeRecord>
}

/** The aggregated durations the stats panel shows. */
export interface ReadtimeAggregate {
  todayMs: number
  weekMs: number
  monthMs: number
  yearMs: number
  totalMs: number
}

const DAY_MS = 86_400_000

/** Local calendar date key 'YYYY-MM-DD' for a timestamp. */
export function dayKey(ms: number): string {
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Epoch ms of the local calendar week start (Monday 00:00) containing `ms`. */
export function startOfWeekMs(ms: number): number {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  const day = date.getDay()
  const diff = (day + 6) % 7 // Monday = 0
  date.setDate(date.getDate() - diff)
  return date.getTime()
}

/** Epoch ms of the local calendar month start. */
export function startOfMonthMs(ms: number): number {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  date.setDate(1)
  return date.getTime()
}

/** Epoch ms of the local calendar year start. */
export function startOfYearMs(ms: number): number {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  date.setMonth(0, 1)
  return date.getTime()
}

/**
 * Add `ms` of reading to one file's bucket. Pure: returns the merged record
 * (and a boolean whether it actually changed).
 */
export function mergeReadtime(
  records: Readonly<Record<string, ReadtimeRecord>>,
  rel: string,
  date: string,
  ms: number,
  nowMs: number,
): ReadtimeRecord {
  const previous = records[rel]
  const days = { ...(previous?.days ?? {}) }
  days[date] = (days[date] ?? 0) + ms
  return { rel, days, updatedAt: nowMs }
}

/** Sum of a record map between (inclusive) two day keys; '' bounds mean open. */
function sumBetween(records: Readonly<Record<string, ReadtimeRecord>>, from: string, to: string | null): number {
  let sum = 0
  for (const record of Object.values(records)) {
    for (const [date, ms] of Object.entries(record.days)) {
      if (from !== '' && date < from) continue
      if (to !== null && date > to) continue
      sum += ms
    }
  }
  return sum
}

/** Aggregate the per-file buckets into the five durations. */
export function aggregateReadtime(
  records: Readonly<Record<string, ReadtimeRecord>>,
  nowMs: number,
): ReadtimeAggregate {
  const today = dayKey(nowMs)
  const week = dayKey(startOfWeekMs(nowMs))
  const month = dayKey(startOfMonthMs(nowMs))
  const year = dayKey(startOfYearMs(nowMs))
  return {
    todayMs: sumBetween(records, today, today),
    weekMs: sumBetween(records, week, null),
    monthMs: sumBetween(records, month, null),
    yearMs: sumBetween(records, year, null),
    totalMs: sumBetween(records, '', null),
  }
}

/** Rolling per-day series of the last `n` days (zeros included), newest last. */
export function recentDaySeries(
  records: Readonly<Record<string, ReadtimeRecord>>,
  nowMs: number,
  n = 7,
): Array<{ date: string; ms: number }> {
  const today = new Date(nowMs)
  const out: Array<{ date: string; ms: number }> = []
  for (let index = n - 1; index >= 0; index -= 1) {
    const date = new Date(today)
    date.setHours(0, 0, 0, 0)
    date.setDate(date.getDate() - index)
    const key = dayKey(date.getTime())
    let ms = 0
    for (const record of Object.values(records)) {
      ms += record.days[key] ?? 0
    }
    out.push({ date: key, ms })
  }
  return out
}
