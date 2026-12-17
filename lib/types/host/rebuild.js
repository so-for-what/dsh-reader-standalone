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
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { anyStale, idleStatus, judgeStaleness, tailLog, } from "../core/rebuild.js";
/** Artefacts whose OLDEST timestamp decides whether `lib/` is stale. */
const LIB_ARTEFACTS = ['index.js', 'client.js', 'server.js', 'mcp.js'];
/** The standalone UI's entry document (assets are rewritten with it). */
const WEB_ARTEFACT = 'web/index.html';
/** Source extensions that end up in a bundle. */
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.css']);
/** Hard ceiling on one build step (a wedged tool must not hold the lock). */
const STEP_TIMEOUT_MS = 10 * 60 * 1000;
/** A lock older than this is assumed abandoned (crash / SIGKILL / reboot). */
const LOCK_STALE_MS = 15 * 60 * 1000;
/** How much build output to keep for the operator. */
const LOG_TAIL_CHARS = 8_000;
/** Environment variable that turns the feature off entirely. */
export const REBUILD_DISABLE_ENV = 'DSH_READER_NO_REBUILD';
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
export function findPackageRoot(from) {
    let dir = from ?? path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 8; depth += 1) {
        if (existsSync(path.join(dir, 'package.json')) && existsSync(path.join(dir, 'src')))
            return dir;
        const parent = path.dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return null;
}
/** Newest mtime (epoch ms) of every source file under `<root>/src`. */
async function newestSourceMtime(root) {
    let newest = 0;
    let entries;
    try {
        entries = await readdir(path.join(root, 'src'), { recursive: true, withFileTypes: true });
    }
    catch {
        return 0;
    }
    const stamp = async (file) => {
        try {
            const info = await stat(file);
            if (info.mtimeMs > newest)
                newest = info.mtimeMs;
        }
        catch {
            // A file that vanished mid-scan just does not participate.
        }
    };
    // `readdir` returns directories too; stat every entry and let the extension
    // filter below decide. Parallel because a 127-file tree is otherwise 127
    // sequential syscalls on a cold cache.
    await Promise.all(entries.map(async (entry) => {
        if (entry.isDirectory())
            return;
        if (!SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
            return;
        const parent = entry.parentPath
            ?? entry.path
            ?? path.join(root, 'src');
        await stamp(path.join(parent, entry.name));
    }));
    return newest;
}
/** mtime of one path (0 when absent — never built counts as stale). */
async function mtimeOf(file) {
    try {
        return (await stat(file)).mtimeMs;
    }
    catch {
        return 0;
    }
}
/** Oldest mtime across the `lib/` artefacts (0 when any is missing). */
async function oldestLibMtime(root) {
    const stamps = await Promise.all(LIB_ARTEFACTS.map((name) => mtimeOf(path.join(root, 'lib', name))));
    const missing = stamps.some((stamp) => stamp === 0);
    return missing ? 0 : Math.min(...stamps);
}
/** Resolve the `pnpm` executable: PATH first, then the running node's own dir. */
function resolvePnpm() {
    const names = process.platform === 'win32' ? ['pnpm.cmd', 'pnpm.exe', 'pnpm'] : ['pnpm'];
    const dirs = [path.dirname(process.execPath), ...(process.env.PATH ?? '').split(path.delimiter)];
    for (const dir of dirs) {
        if (dir === '')
            continue;
        for (const name of names) {
            const candidate = path.join(dir, name);
            if (existsSync(candidate))
                return candidate;
        }
    }
    return null;
}
/** Run one npm script, streaming its output into `onChunk`. */
function runScript(pnpm, cwd, script, onChunk) {
    return new Promise((resolve) => {
        const child = spawn(pnpm, ['run', script], {
            cwd,
            // Non-interactive and plain: the log is shown in a reader panel, not a TTY.
            env: {
                ...process.env,
                PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
                CI: '1',
                NO_COLOR: '1',
                FORCE_COLOR: '0',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, STEP_TIMEOUT_MS);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk) => onChunk(chunk));
        child.stderr?.on('data', (chunk) => onChunk(chunk));
        child.once('error', (error) => {
            clearTimeout(timer);
            onChunk(`\n${error.message}\n`);
            resolve({ code: null, timedOut });
        });
        child.once('close', (code) => {
            clearTimeout(timer);
            resolve({ code, timedOut });
        });
    });
}
/**
 * The rebuild controller: staleness judgement plus one serialised build run.
 *
 * Holds no timers and no background loop — `status()` is cheap enough to poll
 * while a run is in flight, which is exactly how the toolbar uses it.
 */
export class RebuildService {
    /** The in-memory status (mtimes refreshed on every `status()`). */
    current;
    /** True while `run()` is in flight in THIS process. */
    running = false;
    /** Absolute package root, or null when the source tree is not reachable. */
    root;
    /**
     * @param packageRoot - override for tests; defaults to walking up from here.
     */
    constructor(packageRoot) {
        this.root = packageRoot === undefined ? findPackageRoot() : packageRoot;
        this.current = idleStatus({ src: 0, lib: 0, web: 0 });
    }
    /** Whether the operator disabled the feature via the environment. */
    get disabled() {
        const value = process.env[REBUILD_DISABLE_ENV];
        return value !== undefined && value !== '' && value !== '0' && value !== 'false';
    }
    /** The package root this service builds (null when unreachable). */
    get packageRoot() {
        return this.root;
    }
    /** Re-read the four timestamps the judgement needs. */
    async readMtimes() {
        if (this.root === null)
            return null;
        const [src, lib, web] = await Promise.all([
            newestSourceMtime(this.root),
            oldestLibMtime(this.root),
            mtimeOf(path.join(this.root, WEB_ARTEFACT)),
        ]);
        return { src, lib, web };
    }
    /**
     * Current status, with the staleness re-derived from disk.
     *
     * The mtimes are re-read on every call — that is what makes the badge honest
     * after an external `pnpm build` (or an agent) touched the tree. A read
     * failure keeps the last known timestamps instead of flipping to "aligned".
     *
     * @returns the status the toolbar renders.
     */
    async status() {
        const mtimes = await this.readMtimes();
        if (mtimes !== null) {
            this.current = {
                ...this.current,
                mtimes,
                stale: judgeStaleness(mtimes),
                ...(this.current.state === 'idle' ? {} : {}),
            };
        }
        return this.current;
    }
    /**
     * Begin an alignment run, or explain why not.
     *
     * @returns `{started, reason, status}`; the caller polls `status()` after.
     */
    async start() {
        if (this.disabled)
            return { started: false, reason: 'disabled', status: await this.status() };
        if (this.root === null)
            return { started: false, reason: 'no-package', status: await this.status() };
        if (this.running)
            return { started: false, reason: 'running', status: await this.status() };
        const status = await this.status();
        if (!anyStale(status.stale))
            return { started: false, reason: 'aligned', status };
        const lock = await this.acquireLock(this.root);
        if (lock === null)
            return { started: false, reason: 'locked', status };
        const steps = [];
        if (status.stale.lib)
            steps.push('lib');
        if (status.stale.web)
            steps.push('web');
        this.running = true;
        this.current = {
            ...status,
            state: 'running',
            step: steps[0] ?? null,
            startedAt: Date.now(),
            finishedAt: null,
            log: '',
            message: '',
            restartRequired: false,
            rebuilt: [],
        };
        // Deliberately not awaited: the route answers immediately and the toolbar
        // polls. A build outlives the HTTP request that asked for it (same posture
        // as the background job registries).
        void this.run(steps, lock);
        return { started: true, reason: null, status: this.current };
    }
    /** Execute the planned steps, then settle the status. */
    async run(steps, lockPath) {
        const pnpm = resolvePnpm();
        let failed = null;
        let rebuiltLib = false;
        /** Sides that actually completed a build (the client refreshes for `web`). */
        const done = [];
        const append = (chunk) => {
            this.current = { ...this.current, log: tailLog(this.current.log + chunk, LOG_TAIL_CHARS) };
        };
        try {
            if (pnpm === null) {
                failed = { step: steps[0] ?? 'lib', message: 'pnpm not found on PATH' };
            }
            else {
                for (const step of steps) {
                    this.current = { ...this.current, step };
                    const script = step === 'lib' ? 'build' : 'build:web';
                    append(`\n$ pnpm run ${script}\n`);
                    const result = await runScript(pnpm, this.root, script, append);
                    const ok = result.code === 0 && !result.timedOut;
                    if (ok) {
                        done.push(step);
                        if (step === 'lib')
                            rebuiltLib = true;
                    }
                    if (!ok) {
                        failed = {
                            step,
                            message: result.timedOut
                                ? `pnpm run ${script} timed out after ${Math.round(STEP_TIMEOUT_MS / 60_000)} min`
                                : `pnpm run ${script} exited with ${result.code ?? 'no code'}`,
                        };
                        break;
                    }
                }
            }
        }
        catch (error) {
            failed = {
                step: steps[0] ?? 'lib',
                message: error instanceof Error ? error.message : String(error),
            };
        }
        finally {
            this.running = false;
            await unlink(lockPath).catch(() => undefined);
        }
        // Re-derive the truth from disk rather than trusting the exit codes: a
        // build can exit 0 and still leave an artefact older than the sources
        // (a tool that skipped work), and that is exactly the drift this feature
        // exists to end.
        const mtimes = await this.readMtimes();
        const stale = mtimes === null ? this.current.stale : judgeStaleness(mtimes);
        const state = failed === null && !anyStale(stale) ? 'done' : 'failed';
        this.current = {
            ...this.current,
            state,
            ...(mtimes === null ? {} : { mtimes, stale }),
            step: failed === null ? null : failed.step,
            finishedAt: Date.now(),
            restartRequired: rebuiltLib && failed === null,
            rebuilt: done,
            message: failed === null
                ? (anyStale(stale) ? 'build finished but an artefact is still older than src/' : '')
                : failed.message,
        };
    }
    /**
     * Take the machine-wide lock (a second reader process may be running).
     * @returns the lock path, or null when another live process owns it.
     */
    async acquireLock(root) {
        const lockPath = path.join(root, '.rebuild.lock');
        await mkdir(path.dirname(lockPath), { recursive: true });
        try {
            const handle = await open(lockPath, 'wx');
            await handle.writeFile(`${process.pid} ${Date.now()}\n`, 'utf8');
            await handle.close();
            return lockPath;
        }
        catch {
            // Somebody holds it: stale only if it is old (a SIGKILL leaves the file).
            const age = Date.now() - await mtimeOf(lockPath);
            if (age > LOCK_STALE_MS) {
                await rm(lockPath, { force: true });
                try {
                    const handle = await open(lockPath, 'wx');
                    await handle.writeFile(`${process.pid} ${Date.now()}\n`, 'utf8');
                    await handle.close();
                    return lockPath;
                }
                catch {
                    return null;
                }
            }
            return null;
        }
    }
}
