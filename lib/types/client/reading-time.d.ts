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
/** A tracker state machine over per-document accrued milliseconds. */
export interface ReadtimeTracker {
    getState: () => {
        rel: string | null;
        active: boolean;
        since: number | null;
        accrued: Record<string, number>;
    };
    /** Switch the attributed document (accrues up to `now` first). */
    setRel: (rel: string | null, now: number) => void;
    /** Flip active visibility (accrues up to `now` first when going inactive). */
    setActive: (active: boolean, now: number) => void;
    /** Accrue the elapsed active span into the current document's bucket. */
    tick: (now: number) => void;
    /** Accrue + return every bucket accumulated so far (and reset them). */
    collect: (now: number) => Record<string, number>;
}
/** Create a tracker. */
export declare function createReadtimeTracker(): ReadtimeTracker;
/** Round milliseconds to a whole-second integer for persistence. */
export declare function roundSeconds(ms: number): number;
//# sourceMappingURL=reading-time.d.ts.map