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
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInside } from "./gate.js";
import { LIBRARY_DIR_NAME } from "./library.js";
/**
 * CDP endpoint of the user's real browser. Defaults to `127.0.0.1` rather than
 * `localhost`: on Windows the browser is typically told to bind IPv4 only,
 * while Node resolves `localhost` to `::1` first and fails with ECONNREFUSED.
 * Read per call so an env var set after process start still applies.
 */
function cdpBase() {
    const env = process.env.BROWSER_CDP;
    return env !== undefined && env !== '' ? env : 'http://127.0.0.1:9222';
}
/**
 * Where downloads land in staging, readable by the host. The browser is told
 * to save into a dedicated dir (not the user's normal Downloads) so we never
 * mistake unrelated PDFs for "the one the user just downloaded".
 *
 * Precedence: explicit `DSH_INSTITUTIONAL_DL` → a stable dir under the DSH home
 * (survives reboots / OS temp cleanups and is always on the same side of the
 * host/browser boundary) → the OS temp dir as a last resort.
 */
function stagingDir(fallback = 'institutional-dl') {
    const env = process.env.DSH_INSTITUTIONAL_DL;
    if (env !== undefined && env !== '')
        return env;
    const home = process.env.DSH_HOME;
    if (home !== undefined && home !== '')
        return path.join(home, 'tmp', 'dsh-reader', fallback);
    return path.join(os.tmpdir(), 'dsh-reader', fallback);
}
/** Short-title slug for the paper-inbox naming convention. */
function slugFor(title) {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'paper';
}
const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });
/** Minimal CDP HTTP call (open a tab / list tabs). */
async function cdpJson(sub, init) {
    const response = await fetch(`${cdpBase()}/${sub}`, init);
    if (!response.ok)
        throw new Error(`cdp ${sub} -> ${response.status}`);
    return await response.json();
}
/** Whether the user's real browser (CDP) is reachable right now. */
export async function cdpAlive() {
    try {
        await cdpJson('json/version', { signal: AbortSignal.timeout(4000) });
        return true;
    }
    catch {
        return false;
    }
}
/** Open a tab at the given URL and return its CDP target (null when offline). */
async function cdpOpenTab(url) {
    try {
        return await cdpJson('json/new', { method: 'PUT', body: url });
    }
    catch {
        return null;
    }
}
/** Hosts whose pages carry the publisher's PDF button (used to find the tab). */
const PUBLISHER_HINTS = [
    'ieeexplore', 'doi.org', 'dl.acm.org', 'link.springer', 'sciencedirect',
    'onlinelibrary.wiley', 'arxiv.org', 'scholar.google', 'openreview',
    'researchgate', 'nature.com', 'ieee.org', 'springer', 'tandfonline',
];
/** Host of a URL, '' when unparseable. */
function hostOf(url) {
    if (url === undefined || url === '')
        return '';
    try {
        return new URL(url).hostname.toLowerCase();
    }
    catch {
        return '';
    }
}
/**
 * Pick the tab whose downloads we should redirect: the tab we just opened when
 * we can identify it, otherwise any publisher-looking tab, otherwise the most
 * recently created one. The old hard-coded `ieeexplore || doi.org` filter sent
 * Springer / ACM / ScienceDirect downloads to the browser's default dir.
 */
function pickDownloadTab(tabs, openedUrl) {
    const newestFirst = [...tabs].reverse();
    const host = hostOf(openedUrl);
    if (host !== '') {
        const sameHost = newestFirst.find((tab) => hostOf(tab.url) === host);
        if (sameHost !== undefined)
            return sameHost;
    }
    const publisher = newestFirst.find((tab) => PUBLISHER_HINTS.some((hint) => (tab.url ?? '').includes(hint)));
    return publisher ?? newestFirst[0] ?? null;
}
/**
 * Point a specific tab's downloads at the staging dir. Uses the CDP
 * WebSocket (Node ≥21 global WebSocket) and Browser.setDownloadBehavior, and
 * waits for the command's reply so the redirect is in place *before* the user
 * clicks the publisher's PDF button.
 */
async function pointDownloadsAt(tabWsUrl, dir) {
    const ws = new WebSocket(tabWsUrl);
    await new Promise((resolve, reject) => {
        const finish = (error) => {
            clearTimeout(timer);
            try {
                ws.close();
            }
            catch { /* already closed */ }
            if (error === undefined)
                resolve();
            else
                reject(error);
        };
        const timer = setTimeout(() => finish(new Error('cdp setDownloadBehavior timed out')), 4000);
        ws.onerror = () => finish(new Error('cdp websocket error'));
        ws.onopen = () => {
            ws.send(JSON.stringify({ id: 1, method: 'Browser.setDownloadBehavior', params: { behavior: 'allow', downloadPath: dir, eventsEnabled: true } }));
        };
        ws.onmessage = (event) => {
            let payload;
            try {
                payload = JSON.parse(String(event.data));
            }
            catch {
                return;
            }
            if (payload.id !== 1)
                return;
            finish(payload.error === undefined ? undefined : new Error(payload.error.message ?? 'setDownloadBehavior failed'));
        };
    });
}
/** Read a small slice of a file to check the %PDF magic. */
async function isPdf(file) {
    try {
        const fh = await fs.open(file, 'r');
        const buf = Buffer.alloc(8);
        try {
            const { bytesRead } = await fh.read(buf, 0, 8, 0);
            return bytesRead >= 4 && buf.toString('latin1', 0, 4) === '%PDF';
        }
        finally {
            await fh.close();
        }
    }
    catch {
        return false;
    }
}
/** Expand `%VAR%` (Windows) and `$VAR` / `${VAR}` (POSIX) against an env map. */
export function expandVars(value, env) {
    return value
        .replace(/%([^%]+)%/g, (_, name) => env[name] ?? env[name.toUpperCase()] ?? '')
        .replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, bare) => env[braced ?? bare ?? ''] ?? '');
}
/**
 * Resolve a Windows shell-folder registration (e.g. the Downloads folder id),
 * so a OneDrive-redirected Downloads is still found. Best-effort: any failure
 * (non-Windows, `reg` unavailable, sandboxed process) returns ''.
 */
function windowsShellFolder(id, env) {
    try {
        const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';
        const out = execFileSync('reg', ['query', key, '/v', id], {
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        const line = out.split(/\r?\n/).find((row) => row.includes(id));
        if (line === undefined)
            return '';
        // "<id>    REG_EXPAND_SZ    <path>" — split on the column gaps only, so a
        // path containing single spaces survives intact.
        const cols = line.trim().split(/\s{2,}/);
        return cols.length >= 3 ? (cols[cols.length - 1] ?? '') : '';
    }
    catch {
        return '';
    }
}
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
export function userDownloadsDirs(env = process.env, platform = process.platform) {
    const out = [];
    const add = (value) => {
        if (value === undefined || value === '')
            return;
        const expanded = expandVars(value, env);
        if (expanded !== '' && !out.includes(expanded))
            out.push(expanded);
    };
    if (platform === 'win32') {
        add(windowsShellFolder('{374DE290-123F-4565-9164-39C4925E467B}', env));
        const profile = env.USERPROFILE ?? env.HOME;
        // Join with the *target* platform's rules, not this process's: the function
        // is parameterized by platform so it stays testable off Windows.
        if (profile !== undefined && profile !== '')
            add(path.win32.join(profile, 'Downloads'));
        if (env.OneDrive !== undefined)
            add(path.win32.join(env.OneDrive, 'Downloads'));
        if (env.OneDriveCommercial !== undefined)
            add(path.win32.join(env.OneDriveCommercial, 'Downloads'));
    }
    else if (platform === 'linux' && existsSync('/mnt/c/Users')) {
        try {
            for (const name of readdirSync('/mnt/c/Users')) {
                const profile = `/mnt/c/Users/${name}`;
                // readdir also lists files (desktop.ini, NTUSER.DAT, ...); only a real
                // profile directory can own a Downloads folder.
                try {
                    if (!statSync(profile).isDirectory())
                        continue;
                }
                catch {
                    continue;
                }
                add(`${profile}/Downloads`);
            }
        }
        catch {
            // Unreadable mount — nothing to add.
        }
        // WSL without a Windows-side browser (or WSLg): the download lands on the
        // Linux side of the boundary, so keep the Linux home as a fallback.
        const home = env.HOME;
        if (home !== undefined && home !== '')
            add(path.posix.join(home, 'Downloads'));
    }
    else {
        const home = env.HOME;
        if (home !== undefined && home !== '')
            add(path.posix.join(home, 'Downloads'));
    }
    return out;
}
/** How recent a PDF must be when it is picked out of the user's own Downloads
 *  (a shared folder full of unrelated papers) and the client did not tell us
 *  when the download round started. */
const FALLBACK_FRESH_MS = 60 * 60 * 1000;
/** Clock slack between "page opened" and the file's mtime. */
const SINCE_SLACK_MS = 5_000;
/**
 * Institutional-library half-auto download service.
 */
export class InstitutionalService {
    gate;
    downloadDirs;
    constructor(gate, 
    /** Where the browser saves downloads on *this* machine (injectable for tests). */
    downloadDirs = userDownloadsDirs) {
        this.gate = gate;
        this.downloadDirs = downloadDirs;
    }
    /**
     * Step 1: open the paper in the user's browser and direct downloads to a
     * staging dir. Returns what the user must do next (click the PDF button) —
     * the host cannot do that step for them. `openedAt` is echoed back on the
     * collect call so only files downloaded after this moment are considered.
     */
    async prepare(cwd, target) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return fail(verdict.error.code, verdict.error.message);
        // Precedence: explicit url > DOI > Google Scholar search by title (so a
        // cite without a DOI still lands the browser somewhere to click in).
        const url = target.url !== undefined && target.url !== ''
            ? target.url
            : target.doi !== undefined && target.doi !== ''
                ? `https://doi.org/${target.doi}`
                : target.title.trim() !== ''
                    ? `https://scholar.google.com/scholar?q=${encodeURIComponent(target.title)}`
                    : '';
        if (url === '')
            return fail('not-found', 'no resolvable url, doi or title');
        try {
            const dir = stagingDir();
            await fs.mkdir(dir, { recursive: true });
            const cdpUp = await cdpAlive();
            if (cdpUp) {
                // Best-effort: open the page and point downloads at the staging dir.
                const opened = await cdpOpenTab(url);
                let wsUrl = opened?.webSocketDebuggerUrl ?? '';
                if (wsUrl === '') {
                    // Older browsers may not answer /json/new with the target — fall back
                    // to locating the tab by host/publisher.
                    try {
                        const tabs = await cdpJson('json/list');
                        wsUrl = pickDownloadTab(tabs, url)?.webSocketDebuggerUrl ?? '';
                    }
                    catch { /* best-effort */ }
                }
                if (wsUrl !== '') {
                    try {
                        await pointDownloadsAt(wsUrl, dir);
                    }
                    catch { /* downloads fall back to the user's own dir */ }
                }
            }
            // Regardless of CDP: instructions are the same — the user downloads the
            // PDF and we collect it. Only the "open it for you" nicety depends on
            // CDP being up.
            return ok({
                openedUrl: url,
                stagingDir: dir,
                openedAt: Date.now(),
                instruction: cdpUp
                    ? '已在你的浏览器打开该文章页。请在浏览器里点击该文章的 PDF / 下载按钮保存，完成后点「下好了，取回」，我会自动取回 PDF 并归位。'
                    : `请在浏览器打开 ${url} ，点该文章的 PDF / 下载按钮保存（机构登录态）。完成后点「下好了，取回」，我会自动取回并归位。`,
            });
        }
        catch (error) {
            return fail('internal', error instanceof Error ? error.message : String(error));
        }
    }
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
    async collect(cwd, target) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return fail(verdict.error.code, verdict.error.message);
        const libRoot = path.join(verdict.canonical, LIBRARY_DIR_NAME);
        const tmpDir = path.join(libRoot, 'tmp');
        // When an explicit staging dir is configured the user downloads into it
        // (the host points the browser there); no need to mix in personal
        // Downloads. Without the env var the default staging dir is still ours,
        // so we also consult the browser's own download dir.
        const explicitStaging = process.env.DSH_INSTITUTIONAL_DL !== undefined && process.env.DSH_INSTITUTIONAL_DL !== '';
        const freshAfter = target.since !== undefined && Number.isFinite(target.since)
            ? target.since - SINCE_SLACK_MS
            : Date.now() - FALLBACK_FRESH_MS;
        const searches = [{ dir: stagingDir(), freshAfter: 0 }];
        if (!explicitStaging) {
            for (const dir of this.downloadDirs())
                searches.push({ dir, freshAfter });
        }
        let candidate = null;
        const scanned = [];
        for (const { dir, freshAfter: after } of searches) {
            let names;
            try {
                names = await fs.readdir(dir);
            }
            catch {
                continue;
            }
            scanned.push(dir);
            for (const name of names) {
                if (!name.toLowerCase().endsWith('.pdf'))
                    continue;
                const file = path.join(dir, name);
                const stat = await fs.stat(file).catch(() => null);
                if (stat === null)
                    continue;
                if (stat.mtimeMs < after)
                    continue;
                if (!(await isPdf(file)))
                    continue;
                if (candidate === null || stat.mtimeMs > candidate.mtime)
                    candidate = { file, mtime: stat.mtimeMs };
            }
        }
        if (candidate === null) {
            const where = scanned.length > 0 ? `（已查找：${scanned.join('、')}）` : '';
            const window = explicitStaging ? '' : '，且只认本轮新下载的文件';
            return fail('not-found', `未在下载目录找到新的 PDF${where}${window}。请在浏览器里先点击该文章 PDF 按钮保存为 PDF。`);
        }
        const name = `${slugFor(target.title)}-${(target.source ?? 'inst').toLowerCase()}.pdf`;
        const targetPath = path.join(tmpDir, name);
        if (!isPathInside(libRoot, targetPath))
            return fail('path-outside-root', 'path escapes library');
        await fs.mkdir(tmpDir, { recursive: true });
        await fs.copyFile(candidate.file, targetPath);
        const rel = `tmp/${name}`;
        return ok({ downloadedPath: rel, name });
    }
}
