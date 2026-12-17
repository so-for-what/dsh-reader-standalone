/**
 * Rebuild service: what the toolbar's 「对齐两侧产物」 button asks the host to do.
 *
 * One source tree, two front ends (see `core/rebuild.ts`): `lib/` for the dsh
 * plugin half and `web/` for the standalone UI. Building only one of them is how
 * the two surfaces start disagreeing about what the reader can do — and nothing
 * in the UI used to say so, so the mismatch was only ever noticed as "the 3847
 * page is missing a button". This service exposes the same judgement
 * `scripts/autobuild.sh` makes, on demand.
 *
 * Three deliberate properties:
 *
 * - **The command set is fixed.** The button runs exactly the two package
 *   scripts (`pnpm build`, `pnpm build:web`); nothing from the request reaches
 *   the command line. A rebuild is therefore never a remote-shell: the worst a
 *   caller can do is spend a few seconds and rewrite the same files a build
 *   would have rewritten anyway.
 * - **One run at a time, process-wide AND machine-wide.** A double click must
 *   not spawn two tsc runs into the same `lib/`, and `dsh web` + the standalone
 *   server are two processes that could otherwise build simultaneously. The
 *   in-process flag handles the first, the lock file the second.
 * - **Only the stale side is rebuilt.** Rebuilding `lib/` when it is current
 *   would set `restartRequired` and make the user restart `dsh web` for nothing.
 *
 * @module dsh-reader/host/rebuild
 */
import { type RebuildStartResult, type RebuildStatus } from '../core/rebuild.ts';
/** Environment variable that turns the feature off entirely. */
export declare const REBUILD_DISABLE_ENV = "DSH_READER_NO_REBUILD";
/**
 * Locate the reader package root by walking up from this module.
 *
 * The same source is bundled into `lib/*.js` (run from the package root) and
 * imported directly from `src/host/` (tests), so neither a fixed `..` nor
 * `process.cwd()` is reliable. The marker is `package.json` + a sibling `src/`.
 *
 * @param from - starting directory (defaults to this module's directory).
 * @returns the absolute package root, or null when it cannot be found.
 */
export declare function findPackageRoot(from?: string): string | null;
/**
 * The rebuild controller: staleness judgement plus one serialised build run.
 *
 * Holds no timers and no background loop — `status()` is cheap enough to poll
 * while a run is in flight, which is exactly how the toolbar uses it.
 */
export declare class RebuildService {
    /** The in-memory status (mtimes refreshed on every `status()`). */
    private current;
    /** True while `run()` is in flight in THIS process. */
    private running;
    /** Absolute package root, or null when the source tree is not reachable. */
    private readonly root;
    /**
     * @param packageRoot - override for tests; defaults to walking up from here.
     */
    constructor(packageRoot?: string | null);
    /** Whether the operator disabled the feature via the environment. */
    private get disabled();
    /** The package root this service builds (null when unreachable). */
    get packageRoot(): string | null;
    /** Re-read the four timestamps the judgement needs. */
    private readMtimes;
    /**
     * Current status, with the staleness re-derived from disk.
     *
     * The mtimes are re-read on every call — that is what makes the badge honest
     * after an external `pnpm build` (or an agent) touched the tree. A read
     * failure keeps the last known timestamps instead of flipping to "aligned".
     *
     * @returns the status the toolbar renders.
     */
    status(): Promise<RebuildStatus>;
    /**
     * Begin an alignment run, or explain why not.
     *
     * @returns `{started, reason, status}`; the caller polls `status()` after.
     */
    start(): Promise<RebuildStartResult>;
    /** Execute the planned steps, then settle the status. */
    private run;
    /**
     * Take the machine-wide lock (a second reader process may be running).
     * @returns the lock path, or null when another live process owns it.
     */
    private acquireLock;
}
//# sourceMappingURL=rebuild.d.ts.map