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
    rel: string;
    /** Calendar-day buckets: 'YYYY-MM-DD' → active reading ms. */
    days: Record<string, number>;
    /** Epoch ms of the last write. */
    updatedAt: number;
}
/** The persisted per-workspace readtime file. */
export interface ReadtimeFile {
    records: Record<string, ReadtimeRecord>;
}
/** The aggregated durations the stats panel shows. */
export interface ReadtimeAggregate {
    todayMs: number;
    weekMs: number;
    monthMs: number;
    yearMs: number;
    totalMs: number;
}
/** Local calendar date key 'YYYY-MM-DD' for a timestamp. */
export declare function dayKey(ms: number): string;
/** Epoch ms of the local calendar week start (Monday 00:00) containing `ms`. */
export declare function startOfWeekMs(ms: number): number;
/** Epoch ms of the local calendar month start. */
export declare function startOfMonthMs(ms: number): number;
/** Epoch ms of the local calendar year start. */
export declare function startOfYearMs(ms: number): number;
/**
 * Add `ms` of reading to one file's bucket. Pure: returns the merged record
 * (and a boolean whether it actually changed).
 */
export declare function mergeReadtime(records: Readonly<Record<string, ReadtimeRecord>>, rel: string, date: string, ms: number, nowMs: number): ReadtimeRecord;
/** Aggregate the per-file buckets into the five durations. */
export declare function aggregateReadtime(records: Readonly<Record<string, ReadtimeRecord>>, nowMs: number): ReadtimeAggregate;
/** Rolling per-day series of the last `n` days (zeros included), newest last. */
export declare function recentDaySeries(records: Readonly<Record<string, ReadtimeRecord>>, nowMs: number, n?: number): Array<{
    date: string;
    ms: number;
}>;
//# sourceMappingURL=readtime.d.ts.map