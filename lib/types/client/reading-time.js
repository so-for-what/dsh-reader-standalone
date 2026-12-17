/**
 * Client-side reading-time tracker (feature G/H). It is a small pure state
 * machine fed by the reader view: the view tells it which document is open and
 * whether the window is focused + visible; every `tick` it accrues the elapsed
 * active time into that document's day bucket, and `collect` hands the accrued
 * milliseconds to the caller to POST to the host. Nothing here touches the
 * DOM — the policy hook (`setActive` / `setRel` / `tick` / `collect`) is pure,
 * so the "only active+visible dwell counts, attributed to the open document"
 * rules are testable with fake timestamps.
 *
 * Policy (as implemented by the caller): active = reader view mounted AND
 * window focused AND not hidden; page turns do not restart the clock (the
 * same document keeps accruing); any interaction while active counts; dialogs
 * (AI / OCR / compare) belong to the currently open document.
 * @module dsh-reader/client/reading-time
 */
/** Create a tracker. */
export function createReadtimeTracker() {
    let rel = null;
    let active = false;
    let since = null;
    const accrued = {};
    const accrue = (now) => {
        if (!active || rel === null || since === null) {
            since = now;
            return;
        }
        const span = now - since;
        if (span > 0)
            accrued[rel] = (accrued[rel] ?? 0) + span;
        since = now;
    };
    return {
        getState() {
            return { rel, active, since, accrued: { ...accrued } };
        },
        setRel(next, now) {
            if (next === rel)
                return;
            accrue(now);
            rel = next;
            since = rel === null ? null : now;
        },
        setActive(next, now) {
            if (next === active)
                return;
            if (active)
                accrue(now);
            active = next;
            since = active ? now : null;
        },
        tick(now) {
            accrue(now);
        },
        collect(now) {
            accrue(now);
            const out = { ...accrued };
            for (const key of Object.keys(accrued))
                delete accrued[key];
            return out;
        },
    };
}
/** Round milliseconds to a whole-second integer for persistence. */
export function roundSeconds(ms) {
    return Math.round(ms / 1000) * 1000;
}
