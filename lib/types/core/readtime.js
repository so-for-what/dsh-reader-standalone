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
const DAY_MS = 86_400_000;
/** Local calendar date key 'YYYY-MM-DD' for a timestamp. */
export function dayKey(ms) {
    const date = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
/** Epoch ms of the local calendar week start (Monday 00:00) containing `ms`. */
export function startOfWeekMs(ms) {
    const date = new Date(ms);
    date.setHours(0, 0, 0, 0);
    const day = date.getDay();
    const diff = (day + 6) % 7; // Monday = 0
    date.setDate(date.getDate() - diff);
    return date.getTime();
}
/** Epoch ms of the local calendar month start. */
export function startOfMonthMs(ms) {
    const date = new Date(ms);
    date.setHours(0, 0, 0, 0);
    date.setDate(1);
    return date.getTime();
}
/** Epoch ms of the local calendar year start. */
export function startOfYearMs(ms) {
    const date = new Date(ms);
    date.setHours(0, 0, 0, 0);
    date.setMonth(0, 1);
    return date.getTime();
}
/**
 * Add `ms` of reading to one file's bucket. Pure: returns the merged record
 * (and a boolean whether it actually changed).
 */
export function mergeReadtime(records, rel, date, ms, nowMs) {
    const previous = records[rel];
    const days = { ...(previous?.days ?? {}) };
    days[date] = (days[date] ?? 0) + ms;
    return { rel, days, updatedAt: nowMs };
}
/** Sum of a record map between (inclusive) two day keys; '' bounds mean open. */
function sumBetween(records, from, to) {
    let sum = 0;
    for (const record of Object.values(records)) {
        for (const [date, ms] of Object.entries(record.days)) {
            if (from !== '' && date < from)
                continue;
            if (to !== null && date > to)
                continue;
            sum += ms;
        }
    }
    return sum;
}
/** Aggregate the per-file buckets into the five durations. */
export function aggregateReadtime(records, nowMs) {
    const today = dayKey(nowMs);
    const week = dayKey(startOfWeekMs(nowMs));
    const month = dayKey(startOfMonthMs(nowMs));
    const year = dayKey(startOfYearMs(nowMs));
    return {
        todayMs: sumBetween(records, today, today),
        weekMs: sumBetween(records, week, null),
        monthMs: sumBetween(records, month, null),
        yearMs: sumBetween(records, year, null),
        totalMs: sumBetween(records, '', null),
    };
}
/** Rolling per-day series of the last `n` days (zeros included), newest last. */
export function recentDaySeries(records, nowMs, n = 7) {
    const today = new Date(nowMs);
    const out = [];
    for (let index = n - 1; index >= 0; index -= 1) {
        const date = new Date(today);
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() - index);
        const key = dayKey(date.getTime());
        let ms = 0;
        for (const record of Object.values(records)) {
            ms += record.days[key] ?? 0;
        }
        out.push({ date: key, ms });
    }
    return out;
}
