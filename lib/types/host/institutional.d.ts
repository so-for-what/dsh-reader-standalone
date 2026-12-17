/**
 * Institutional-library download (half-automatic): for papers not on arXiv
 * (IEEE / ACM / Springer …) the only reliable way past the publisher's
 * browser-JS anti-bot is to let a REAL authenticated browser perform the
 * download — and here the user already has a USTC (CAS) session in their
 * CDP browser. This service:
 *
 *  1. opens the paper page in that browser (CDP),
 *  2. points the browser's downloads at a host-readable staging dir,
 *  3. after the user clicks the publisher's PDF button, collects the fresh
 *     PDF from that dir, validates the %PDF magic, renames it to the
 *     paper-inbox convention (`<short-title>-<source>.pdf`) and moves it
 *     into `library/tmp/`.
 *
 * The one step that cannot be automated is the actual click on the
 * publisher's PDF button (their anti-bot is designed exactly to require a
 * real user gesture) — everything else is automatic.
 *
 * Everything this module needs to know about the *machine* (as opposed to the
 * workspace) is derived at call time and never hard-coded: DSH gets migrated
 * between boxes, and this plugin grew up in WSL with the Windows browser on
 * the far side of `/mnt/c` (a host-side `/mnt/c/Users/<old-user>/Downloads`
 * path means nothing on the next machine). So the CDP endpoint, the staging
 * dir and the browser's download dir are all resolved from the environment —
 * see `cdpBase()`, `stagingDir()` and `userDownloadsDirs()`.
 * @module dsh-reader/host/institutional
 */
import type { ReaderEnvelope } from '../core/types.ts';
import { type WorkspaceGate } from './gate.ts';
/** Whether the user's real browser (CDP) is reachable right now. */
export declare function cdpAlive(): Promise<boolean>;
/** Expand `%VAR%` (Windows) and `$VAR` / `${VAR}` (POSIX) against an env map. */
export declare function expandVars(value: string, env: NodeJS.ProcessEnv): string;
/**
 * Candidate "the browser probably saved it here" directories for the machine we
 * actually run on — never a hard-coded user name:
 *
 *  - Windows: the registered Downloads shell folder (authoritative, follows a
 *    OneDrive redirect), then `%USERPROFILE%\Downloads`, then the OneDrive
 *    variants.
 *  - WSL: the Windows profiles under `/mnt/c/Users/*` plus `$HOME/Downloads` —
 *    the browser is usually a Windows process (so it saves on the Windows side
 *    of the boundary), but a Linux-side / WSLg browser saves under the Linux
 *    home instead.
 *  - Elsewhere: `$HOME/Downloads`.
 *
 * Missing dirs are kept in the list (the caller skips unreadable ones) so the
 * "nothing found" error can show what was looked at.
 */
export declare function userDownloadsDirs(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string[];
/**
 * Institutional-library half-auto download service.
 */
export declare class InstitutionalService {
    private readonly gate;
    /** Where the browser saves downloads on *this* machine (injectable for tests). */
    private readonly downloadDirs;
    constructor(gate: WorkspaceGate, 
    /** Where the browser saves downloads on *this* machine (injectable for tests). */
    downloadDirs?: () => string[]);
    /**
     * Step 1: open the paper in the user's browser and direct downloads to a
     * staging dir. Returns what the user must do next (click the PDF button) —
     * the host cannot do that step for them. `openedAt` is echoed back on the
     * collect call so only files downloaded after this moment are considered.
     */
    prepare(cwd: string, target: {
        title: string;
        doi?: string;
        url?: string;
    }): Promise<ReaderEnvelope<{
        openedUrl: string;
        stagingDir: string;
        openedAt: number;
        instruction: string;
    }>>;
    /**
     * Step 2: collect the PDF the user just downloaded. Scans the staging dir
     * first, then falls back to the browser's own download dir(s) for this
     * machine; takes the newest *.pdf, validates %PDF, renames to
     * `<short-title>-<source>.pdf` and moves it into `library/tmp/`.
     *
     * The staging dir is ours and dedicated, so anything in it is fair game. The
     * user's Downloads is shared with everything else they save, so there only a
     * file newer than `since` (the prepare timestamp) counts — or, when the
     * client did not send one, a file from the last `FALLBACK_FRESH_MS`.
     */
    collect(cwd: string, target: {
        title: string;
        source?: string;
        since?: number;
    }): Promise<ReaderEnvelope<{
        downloadedPath: string;
        name: string;
    }>>;
}
//# sourceMappingURL=institutional.d.ts.map