/**
 * Rebuild alignment: the shared status shape and the pure staleness judgement.
 *
 * Why this exists. One source tree produces two front ends — `lib/` (what the
 * dsh plugin half loads on 3080) and `web/` (the standalone UI the 3847 server
 * hosts). Running only `pnpm build` leaves the standalone UI on an old build,
 * and the two surfaces then disagree about what the reader can do. The shell
 * script `scripts/autobuild.sh` guards this with a daily timer; this module is
 * the same judgement, exposed to the UI so a human can ask for it now.
 *
 * The comparison is mtime-based and deliberately dumb: only the *newest*
 * source file against the *oldest* artifact of each side. Anything cleverer
 * (content hashes, dependency graphs) would need its own cache and would still
 * answer the only question that matters — "is what is on disk older than what
 * I edited?".
 *
 * All pure (no fs, no clock): the host passes timestamps in, the client renders
 * them, and the arithmetic is unit-testable without touching a real build.
 * @module dsh-reader/core/rebuild
 */
/** The status before anything has been built from this process. */
export function idleStatus(mtimes) {
    return {
        state: 'idle',
        step: null,
        stale: judgeStaleness(mtimes),
        mtimes,
        startedAt: null,
        finishedAt: null,
        log: '',
        message: '',
        restartRequired: false,
        rebuilt: [],
    };
}
/**
 * Judge both sides against the newest source timestamp.
 *
 * A missing artefact reads as timestamp 0, so a checkout that has never been
 * built reports "stale" instead of "aligned" — the failure mode that matters,
 * because an unbuilt tree serves nothing at all.
 *
 * @param mtimes - newest source mtime and oldest per-side artefact mtimes.
 * @returns which sides need rebuilding.
 */
export function judgeStaleness(mtimes) {
    return {
        lib: mtimes.src > mtimes.lib,
        web: mtimes.src > mtimes.web,
    };
}
/**
 * Is anything behind? (The button's badge, and the short-circuit for "no work".)
 * @param stale - the staleness pair.
 * @returns true when at least one side needs rebuilding.
 */
export function anyStale(stale) {
    return stale.lib || stale.web;
}
/**
 * Keep the last `limit` characters of a growing log.
 * @param log - the accumulated output.
 * @param limit - how much to keep (characters).
 * @returns the tail, prefixed with a marker when something was dropped.
 */
export function tailLog(log, limit = 8_000) {
    if (log.length <= limit)
        return log;
    return `…\n${log.slice(log.length - limit)}`;
}
