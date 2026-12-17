/**
 * Review-index service (host): the file operations' memory.
 *
 * Two indexes are kept in step with the files beside them:
 *
 * - `正式/评价.md` (or any directory that already carries one) — the value index
 *   of a finished archive.
 * - `tmp/待读清单.md` — the staging list of papers downloaded but not yet filed.
 *
 * The governing index of a path is the nearest ancestor directory that has one,
 * with `正式` and `tmp` owning theirs by convention even before the file exists.
 * That single rule covers both layouts in use — papers filed as
 * `正式/<article>/x.pdf` and loose files dropped straight into a directory —
 * and nested archives (`正式/子库/评价.md`) without hardcoding any depth.
 *
 * Every operation here is best-effort and idempotent: the index is a
 * convenience on top of the library, so a failed read/write is logged and
 * swallowed rather than failing the file operation that triggered it, and
 * re-running a sync never duplicates an entry.
 *
 * Skeleton entries carry the *real* paper title when the caller knows it (the
 * recommender does, from the candidate it downloaded) and fall back to the
 * filename otherwise; the permanent identity is the entry's link, so a later
 * rename cannot orphan it.
 * @module dsh-reader/host/review
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { FORMAL_DIR_NAME, GENERATED_DIR_NAMES, LIBRARY_DIR_NAME, STAGING_DIR_NAME, TRASH_DIR_NAME, } from "../core/library-layout.js";
import { PENDING_FILE_NAME, REVIEW_FILE_NAME, detectEditedSides, indexedKeys, pendingIndexTemplate, relinkReviewEntry, removePendingRow, removeReviewEntry, reviewIndexTemplate, syncSummaries, upsertPendingRow, upsertReviewEntry, } from "../core/review-index.js";
import { titleFromFileName } from "../core/seeds.js";
const fail = (code, message) => ({ ok: false, error: { code, message } });
const ok = (value) => ({ ok: true, value });
/** The review-index maintenance service. */
export class ReviewIndexService {
    gate;
    constructor(gate) {
        this.gate = gate;
    }
    /** The change observer `FileOpsService` calls after every mutation. */
    observer() {
        return { changed: (cwd, touched) => this.syncPaths(cwd, touched) };
    }
    /**
     * The pre-write transform `FileOpsService` applies to markdown saves.
     *
     * Only the index file itself is touched, and only its verdict halves: a save
     * of `正式/评价.md` carrying a new 价值总表 cell or 详评 bullet comes back with
     * the other side already filled in. Any other markdown is passed through
     * byte for byte.
     */
    transformer() {
        return {
            transform: async (cwd, rel, content, previous) => {
                try {
                    const libDir = await this.libraryRoot(cwd);
                    if (libDir === null)
                        return content;
                    const owner = await this.ownerIndexOf(libDir, rel);
                    // Only the index file itself: a verdict written into an article's own
                    // notes file has nothing to sync with.
                    if (owner === null || owner.kind !== 'value')
                        return content;
                    const name = rel.replace(/^\/+|\/+$/g, '').split('/').pop() ?? rel;
                    if (name !== REVIEW_FILE_NAME)
                        return content;
                    // A whole-file save carries no "which half did you edit" flag, so the
                    // edited side is derived by diffing against what was on disk. Without
                    // it the sync would overwrite the prose just typed on the other side.
                    const edited = previous === '' ? undefined : detectEditedSides(previous, content);
                    return syncSummaries(content, edited).text;
                }
                catch (error) {
                    console.error('[dsh-reader] review-index transform failed', error);
                    return content;
                }
            },
        };
    }
    /**
     * Record a freshly downloaded paper in the staging list.
     *
     * Called the moment a file lands in `tmp/`, before any post-download step can
     * move it away — the list answers "what did I download that I still have not
     * judged", so it must not depend on the user opting into promotion.
     *
     * @param cwd - the workspace the download ran in.
     * @param rel - library-relative path of the landed file.
     * @param meta - the paper's real title and the source it came from.
     */
    async recordDownload(cwd, rel, meta = {}) {
        try {
            const libDir = await this.libraryRoot(cwd);
            if (libDir === null)
                return;
            const owner = await this.ownerIndexOf(libDir, rel);
            if (owner === null || owner.kind !== 'pending')
                return;
            const entry = this.entryForFile(rel, meta.title);
            const existing = await this.readIndex(owner.file, pendingIndexTemplate());
            const next = upsertPendingRow(existing, entry, meta.source ?? '', today());
            if (next.changed)
                await this.writeIndex(owner.file, next.text);
        }
        catch (error) {
            console.error('[dsh-reader] staging-list record failed', error);
        }
    }
    /**
     * Give a just-filed paper its real title.
     *
     * Promotion derives the entry from the filename (that is all a file operation
     * knows); the recommender knows the actual title, so it is applied here rather
     * than left as a filename-shaped guess. This works only because the entry is
     * identified by its link — never by the text inside it.
     */
    async retitle(cwd, rel, title) {
        const trimmed = title.trim();
        if (trimmed === '')
            return;
        try {
            const libDir = await this.libraryRoot(cwd);
            if (libDir === null)
                return;
            const owner = await this.ownerIndexOf(libDir, rel);
            if (owner === null)
                return;
            const key = keyOf(rel, owner.dir);
            if (key === '')
                return;
            const template = owner.kind === 'pending' ? pendingIndexTemplate() : reviewIndexTemplate();
            const existing = await this.readIndex(owner.file, template);
            const entry = { key, title: trimmed, isDir: await this.isDirectory(path.join(libDir, owner.dir, key)) };
            const next = relinkReviewEntry(existing, { key, title: '' }, entry);
            if (next.changed)
                await this.writeIndex(owner.file, next.text);
        }
        catch (error) {
            console.error('[dsh-reader] review-index retitle failed', error);
        }
    }
    /**
     * Reconcile the index governing each touched path.
     *
     * Both the old and the new location of a mutation arrive here, so a move is
     * seen as "left this index, joined that one" without the caller having to
     * describe which is which.
     */
    async syncPaths(cwd, touched) {
        try {
            const libDir = await this.libraryRoot(cwd);
            if (libDir === null)
                return;
            const done = new Set();
            for (const rel of touched) {
                const owner = await this.ownerIndexOf(libDir, rel);
                if (owner === null || done.has(owner.dir))
                    continue;
                done.add(owner.dir);
                await this.reconcile(libDir, owner);
            }
        }
        catch (error) {
            console.error('[dsh-reader] review-index sync failed', error);
        }
    }
    /**
     * Reconcile one directory on demand (the reader's "sync the index" action).
     *
     * Unlike the automatic pass this one reports what it did — including the
     * entries it dropped — so a manual sync is never a silent rewrite of the
     * operator's document.
     */
    async syncDirectory(cwd, dirRel) {
        const libDir = await this.libraryRoot(cwd);
        if (libDir === null)
            return fail('workspace-unknown', 'path is not inside a registered workspace');
        const owner = await this.indexOwnerOfDirectory(libDir, dirRel);
        if (owner === null) {
            const where = dirRel === '' ? 'the library root' : dirRel;
            return fail('not-found', `no review index in ${where} (expected ${REVIEW_FILE_NAME} or, in ${STAGING_DIR_NAME}/, ${PENDING_FILE_NAME})`);
        }
        try {
            return ok(await this.reconcile(libDir, owner));
        }
        catch (error) {
            return fail('internal', error instanceof Error ? error.message : 'review-index sync failed');
        }
    }
    // ─── internals ───────────────────────────────────────────────────────────
    /** The library root of a workspace, or null when the gate refuses it. */
    async libraryRoot(cwd) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return null;
        return path.join(verdict.canonical, LIBRARY_DIR_NAME);
    }
    /** Every ancestor directory of a path, nearest first ('' = library root). */
    static ancestorDirs(rel) {
        const parts = rel.replace(/^\/+|\/+$/g, '').split('/').filter((part) => part !== '');
        const dirs = [];
        for (let end = parts.length - 1; end >= 0; end -= 1)
            dirs.push(parts.slice(0, end).join('/'));
        return dirs;
    }
    /** The index governing a path, or null when nothing indexes it. */
    async ownerIndexOf(libDir, rel) {
        for (const dir of ReviewIndexService.ancestorDirs(rel)) {
            const owner = await this.indexOwnerOfDirectory(libDir, dir);
            if (owner !== null)
                return owner;
        }
        return null;
    }
    /** The index a directory itself carries, or null when it carries none. */
    async indexOwnerOfDirectory(libDir, dirRel) {
        const dir = dirRel.replace(/^\/+|\/+$/g, '');
        if (dir === TRASH_DIR_NAME || dir.startsWith(`${TRASH_DIR_NAME}/`))
            return null;
        // The library's own staging area, never a nested directory that happens to
        // share its name.
        if (dir === STAGING_DIR_NAME) {
            return { dir, kind: 'pending', file: path.join(libDir, dir, PENDING_FILE_NAME) };
        }
        const reviewFile = path.join(libDir, dir, REVIEW_FILE_NAME);
        if (dir === FORMAL_DIR_NAME || await this.exists(reviewFile)) {
            return { dir, kind: 'value', file: reviewFile };
        }
        return null;
    }
    /** Whether a path exists. */
    async exists(target) {
        try {
            await fs.access(target);
            return true;
        }
        catch {
            return false;
        }
    }
    /** Whether a path is a directory (a missing path guesses from its name). */
    async isDirectory(target) {
        try {
            return (await fs.stat(target)).isDirectory();
        }
        catch {
            return !/\.[a-z0-9]+$/i.test(target);
        }
    }
    /** The entry for a downloaded file (title from the candidate, else the name). */
    entryForFile(rel, title) {
        const name = rel.replace(/^\/+|\/+$/g, '').split('/').pop() ?? rel;
        return { key: name, title: title !== undefined && title.trim() !== '' ? title.trim() : titleFromFileName(name), isDir: false };
    }
    /** Read an index file, or the template when it does not exist yet. */
    async readIndex(file, template) {
        try {
            return await fs.readFile(file, 'utf8');
        }
        catch {
            return template;
        }
    }
    /** Atomic write: temp file in the same directory, then rename. */
    async writeIndex(file, content) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
        try {
            await fs.writeFile(tmp, content, 'utf8');
            await fs.rename(tmp, file);
        }
        catch (error) {
            await fs.rm(tmp, { force: true }).catch(() => { });
            throw error;
        }
    }
    /**
     * The items a directory's index must describe: its article folders and the
     * PDFs sitting directly in it. Notes, READMEs, the index itself and the
     * reader's generated directories are not articles.
     */
    async listItems(libDir, dirRel) {
        let dirents;
        try {
            dirents = await fs.readdir(path.join(libDir, dirRel), { withFileTypes: true });
        }
        catch {
            return [];
        }
        const items = [];
        for (const dirent of dirents) {
            const name = dirent.name;
            if (name.startsWith('.'))
                continue;
            if (dirent.isDirectory() && GENERATED_DIR_NAMES.includes(name))
                continue;
            if (!dirent.isDirectory() && !/\.pdf$/i.test(name))
                continue;
            // The mtime is what dates a row the operator did not just create: a
            // backlog registered after the fact gets the file's real download date
            // rather than the day of the sync.
            const stats = await fs.stat(path.join(libDir, dirRel, name)).catch(() => null);
            items.push({ key: name, isDir: dirent.isDirectory(), mtimeMs: stats?.mtimeMs ?? Date.now() });
        }
        return items.sort((a, b) => a.key.localeCompare(b.key));
    }
    /** Bring one directory's index in line with the files beside it. */
    async reconcile(libDir, owner) {
        const items = await this.listItems(libDir, owner.dir);
        const pending = owner.kind === 'pending';
        const template = pending ? pendingIndexTemplate() : reviewIndexTemplate();
        const existed = await this.exists(owner.file);
        let text = await this.readIndex(owner.file, template);
        const added = [];
        const removed = [];
        for (const item of items) {
            const entry = { key: item.key, title: titleFromFileName(item.key), isDir: item.isDir };
            const next = pending
                ? upsertPendingRow(text, entry, '', dateOf(item.mtimeMs))
                : upsertReviewEntry(text, entry, today());
            if (next.changed)
                added.push(item.key);
            text = next.text;
        }
        // Anything the index lists that is no longer beside it: the entry goes too.
        // A hand-written row without a link is never touched — this module refuses
        // to guess which item it meant.
        const onDisk = new Set(items.map((item) => item.key));
        for (const key of indexedKeys(text)) {
            if (onDisk.has(key))
                continue;
            const next = pending ? removePendingRow(text, { key, title: '' }) : removeReviewEntry(text, { key, title: '' });
            if (next.changed)
                removed.push(key);
            text = next.text;
        }
        // Finally, fill in any verdict that is still a placeholder from the copy the
        // operator already wrote under 详评 (or the other way round). This pass has
        // no author — nobody just typed anything — so it may only fill blanks and
        // never overwrites a verdict, which is exactly what `syncSummaries` does
        // when the edited side is unknown.
        let summaries = 0;
        if (!pending) {
            const synced = syncSummaries(text);
            if (synced.changed) {
                summaries = synced.synced;
                text = synced.text;
            }
        }
        const fileName = pending ? PENDING_FILE_NAME : REVIEW_FILE_NAME;
        const relFile = owner.dir === '' ? fileName : `${owner.dir}/${fileName}`;
        const write = added.length > 0 || removed.length > 0 || !existed || summaries > 0;
        if (write)
            await this.writeIndex(owner.file, text);
        return { updated: write ? [relFile] : [], added, removed, synced: summaries, changed: write };
    }
}
/** The item key of a path: its first segment under the owner directory. */
function keyOf(rel, ownerDir) {
    const clean = rel.replace(/^\/+|\/+$/g, '');
    if (ownerDir === '')
        return clean.split('/')[0] ?? '';
    if (!clean.startsWith(`${ownerDir}/`))
        return clean;
    return clean.slice(ownerDir.length + 1).split('/')[0] ?? '';
}
/** Today's date as `YYYY-MM-DD` (local time — the operator's calendar day). */
function today(now = new Date()) {
    return dateOf(now.getTime());
}
/** One epoch-ms instant as `YYYY-MM-DD` in local time. */
function dateOf(ms) {
    const at = new Date(ms);
    const pad = (value) => String(value).padStart(2, '0');
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}
