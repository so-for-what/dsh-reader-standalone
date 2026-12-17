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

/** Which artefact pair is being (or was last) rebuilt. */
export type RebuildStep = 'lib' | 'web'

/** Lifecycle of the rebuild the reader controls. */
export type RebuildState = 'idle' | 'running' | 'done' | 'failed'

/** Per-side staleness: true when that side's artefacts are older than `src/`. */
export interface RebuildStaleness {
  /** `lib/` — the dsh plugin half (3080, needs a `dsh web` restart to load). */
  lib: boolean
  /** `web/` — the standalone UI (3847, live as soon as it is written). */
  web: boolean
}

/** The timestamps the staleness judgement was made from (epoch ms, 0 = absent). */
export interface RebuildMtimes {
  /** Newest file under `src/`. */
  src: number
  /** Oldest of `lib/index.js` / `lib/client.js` / `lib/server.js` / `lib/mcp.js`. */
  lib: number
  /** `web/index.html`. */
  web: number
}

/** Everything the reader's toolbar needs to render the rebuild button. */
export interface RebuildStatus {
  /** Current lifecycle state. */
  state: RebuildState
  /** Step in flight, or the step that failed; null before the first run. */
  step: RebuildStep | null
  /** Whether each side is currently behind `src/`. */
  stale: RebuildStaleness
  /** The timestamps behind `stale`. */
  mtimes: RebuildMtimes
  /** Epoch ms the current/last run started (null before the first run). */
  startedAt: number | null
  /** Epoch ms the last run settled (null while running or before the first run). */
  finishedAt: number | null
  /** Tail of the build output, newest last (operator-facing detail). */
  log: string
  /**
   * Host-written detail for the last failure: the step plus the tail of what
   * the tool printed. Empty when the last run succeeded.
   */
  message: string
  /**
   * True when the last run rewrote `lib/` — the dsh web process already holds
   * the old bundle in memory, so the plugin half (3080) only changes after a
   * restart, while the standalone UI (3847) is live immediately.
   */
  restartRequired: boolean
  /**
   * Which sides the last run actually rebuilt (empty before the first run).
   *
   * `web` matters as much as `lib` in the UI, for a less obvious reason: vite
   * rebuilds `web/` with `emptyOutDir`, so every asset gets a new content hash
   * and the OLD files stop existing. The page that asked for the rebuild is
   * still running the previous `index.html`, so any chunk it has not loaded yet
   * (the knowledge panel, the compare view, …) would 404 on first open. The
   * client therefore tells the user to refresh — "rebuilt, live immediately" is
   * only true for a page that reloads.
   */
  rebuilt: RebuildStep[]
}

/** The status before anything has been built from this process. */
export function idleStatus(mtimes: RebuildMtimes): RebuildStatus {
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
  }
}

/** Why a start request did not begin a run. */
export type RebuildRefusal = 'running' | 'locked' | 'aligned' | 'disabled' | 'no-package'

/** Result of asking for an alignment run: refused (with a reason) or started. */
export interface RebuildStartResult {
  /** True when this call actually began a run. */
  started: boolean
  /** Machine-readable refusal reason (null when started). */
  reason: RebuildRefusal | null
  /** Status right after the decision — what the caller renders. */
  status: RebuildStatus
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
export function judgeStaleness(mtimes: RebuildMtimes): RebuildStaleness {
  return {
    lib: mtimes.src > mtimes.lib,
    web: mtimes.src > mtimes.web,
  }
}

/**
 * Is anything behind? (The button's badge, and the short-circuit for "no work".)
 * @param stale - the staleness pair.
 * @returns true when at least one side needs rebuilding.
 */
export function anyStale(stale: RebuildStaleness): boolean {
  return stale.lib || stale.web
}

/**
 * Keep the last `limit` characters of a growing log.
 * @param log - the accumulated output.
 * @param limit - how much to keep (characters).
 * @returns the tail, prefixed with a marker when something was dropped.
 */
export function tailLog(log: string, limit = 8_000): string {
  if (log.length <= limit) return log
  return `…\n${log.slice(log.length - limit)}`
}
