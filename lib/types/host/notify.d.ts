/**
 * Bridge from the reader's background runs to a notification plugin.
 *
 * The reader does not depend on any notifier: it emits one structural event
 * whose name and shape the notifier also spells privately (see that plugin's
 * `protocol.ts`). A deployment without a notifier composes nothing on the
 * event, and the emit is a no-op — which is exactly the coupling this seam
 * wants, since "tell me when the search finishes" is orthogonal to reading.
 *
 * Only *settled* runs are announced, and a run the user stopped themself is
 * deliberately silent: they already know, because they pressed stop.
 * @module dsh-reader/host/notify
 */
import type { Context } from '@deepseek-ai/cordis';
import type { RecommendJob } from '../core/recommend-jobs.ts';
/**
 * The announce event. Spelled here rather than imported so neither plugin
 * depends on the other; the notifier listens for this exact string.
 */
export declare const NOTIFY_PUBLISH_EVENT = "notify/publish";
/** The payload carried by {@link NOTIFY_PUBLISH_EVENT}. */
export interface ReaderRunSettledPayload {
    /** Notification category the notifier maps to a switch and a cue. */
    kind: 'reader-find-done';
    /** Toast headline. */
    title: string;
    /** One-line summary. */
    body: string;
    /** Outcome tone. */
    tone: 'success' | 'warning' | 'error' | 'info';
}
declare module '@deepseek-ai/cordis' {
    interface Events {
        /**
         * A background reader run settled, for whichever notification plugin is
         * composed. Emitted best-effort: the reader's own behavior never depends
         * on anyone listening.
         */
        'notify/publish'(payload: ReaderRunSettledPayload): void;
    }
}
/**
 * Describe one settled run, or undefined when it should not be announced.
 * @param job - the run, already in a terminal state.
 * @returns the payload to emit, or undefined for a deliberate silence.
 */
export declare function describeSettledRun(job: RecommendJob): ReaderRunSettledPayload | undefined;
/**
 * Announce one settled run, swallowing any failure: a broken notifier must
 * never surface as a broken search.
 * @param ctx - host context carrying the cordis event bus.
 * @param job - the run, already in a terminal state.
 */
export declare function announceSettledRun(ctx: Context, job: RecommendJob): void;
//# sourceMappingURL=notify.d.ts.map