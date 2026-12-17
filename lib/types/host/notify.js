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
/**
 * The announce event. Spelled here rather than imported so neither plugin
 * depends on the other; the notifier listens for this exact string.
 */
export const NOTIFY_PUBLISH_EVENT = 'notify/publish';
/**
 * Describe one settled run, or undefined when it should not be announced.
 * @param job - the run, already in a terminal state.
 * @returns the payload to emit, or undefined for a deliberate silence.
 */
export function describeSettledRun(job) {
    // A run the user stopped is not news to the user.
    if (job.status === 'stopped')
        return undefined;
    if (job.kind === 'download') {
        const outcomes = job.events.flatMap(event => event.kind === 'item' ? [event.item] : []);
        const saved = outcomes.filter(outcome => outcome.downloadedPath !== null).length;
        const skipped = outcomes.length - saved;
        if (job.status === 'error') {
            return { kind: 'reader-find-done', title: '论文下载失败', body: job.error ?? '下载任务未完成', tone: 'error' };
        }
        if (outcomes.length === 0)
            return undefined;
        const tone = saved === 0 ? 'warning' : 'success';
        const body = skipped === 0 ? `${saved} 篇已入库` : `${saved} 篇已入库，${skipped} 篇跳过`;
        return { kind: 'reader-find-done', title: '论文下载完成', body, tone };
    }
    const query = job.query.trim();
    const label = query === '' ? '找文章' : `找文章：${query}`;
    if (job.status === 'error') {
        return { kind: 'reader-find-done', title: '找文章失败', body: job.error ?? '检索未完成', tone: 'error' };
    }
    const found = job.result?.candidates.length;
    if (found === undefined)
        return { kind: 'reader-find-done', title: '找文章完成', body: label, tone: 'success' };
    return {
        kind: 'reader-find-done',
        title: '找文章完成',
        body: found === 0 ? `${label} — 没有过线候选` : `${label} — 筛出 ${found} 篇候选`,
        tone: found === 0 ? 'warning' : 'success',
    };
}
/**
 * Announce one settled run, swallowing any failure: a broken notifier must
 * never surface as a broken search.
 * @param ctx - host context carrying the cordis event bus.
 * @param job - the run, already in a terminal state.
 */
export function announceSettledRun(ctx, job) {
    const payload = describeSettledRun(job);
    if (payload === undefined)
        return;
    try {
        ctx.emit(NOTIFY_PUBLISH_EVENT, payload);
    }
    catch (error) {
        console.error('[dsh-reader] notification announce failed', error);
    }
}
