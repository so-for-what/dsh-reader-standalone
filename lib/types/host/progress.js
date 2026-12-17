/**
 * Per-workspace reading progress store: every readable library file (pdf / md)
 * keeps a status (unread / reading / finished), a star, and the last-read page
 * for PDFs. Records live in `~/.dsh/storages/dsh-reader/progress-<hash>.json`
 * (isolated per workspace, same scheme as the recommend recall), so opening a
 * paper in a later session can jump straight back to where you left off.
 * @module dsh-reader/host/progress
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readJsonFile, serializeWrite, writeJsonFile } from "./atomic.js";
import { LIBRARY_DIR_NAME } from "./library.js";
import { defaultReaderStorageDir } from "./storage-dir.js";
/** Reading-progress service (workspace-gated, per-workspace persistence). */
export class ProgressService {
    gate;
    storageDir;
    /**
     * @param gate - the root gate every call is checked against.
     * @param storageDir - directory holding the per-root JSON files.
     */
    constructor(gate, storageDir = defaultReaderStorageDir()) {
        this.gate = gate;
        this.storageDir = storageDir;
    }
    progressPath(canonicalCwd) {
        const hash = createHash('sha1').update(canonicalCwd).digest('hex').slice(0, 12);
        return path.join(this.storageDir, `progress-${hash}.json`);
    }
    async load(canonicalCwd) {
        const parsed = await readJsonFile(this.progressPath(canonicalCwd));
        return { items: typeof parsed?.items === 'object' && parsed.items !== null ? parsed.items : {} };
    }
    save(canonicalCwd, file) {
        // best-effort: progress must never break reading
        return writeJsonFile(this.progressPath(canonicalCwd), file).catch(() => { });
    }
    /** Run one read-modify-write cycle serialised against this workspace's file. */
    update(canonicalCwd, mutate) {
        return serializeWrite(this.progressPath(canonicalCwd), async () => {
            const file = await this.load(canonicalCwd);
            const result = await mutate(file);
            await this.save(canonicalCwd, file);
            return result;
        });
    }
    /** Read all progress records of one workspace. */
    async list(cwd) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return {};
        const file = await this.load(verdict.canonical);
        return file.items;
    }
    /**
     * Lazily reconcile one workspace's records against the library files: drop
     * entries whose file no longer exists, and migrate entries whose file moved
     * (a same-name file elsewhere wins by the most recent mtime). The caller
     * tells us which rel paths changed so the scan is cheap.
     */
    async reconcile(canonicalCwd, touched) {
        const libDir = path.join(canonicalCwd, LIBRARY_DIR_NAME);
        const touchedBase = new Set(touched.map((rel) => rel.split('/').pop() ?? rel));
        await this.update(canonicalCwd, async (file) => {
            const targets = touched.length === 0
                ? Object.keys(file.items)
                : Object.keys(file.items).filter((rel) => touchedBase.has(rel.split('/').pop() ?? rel));
            for (const rel of targets) {
                const absolute = path.resolve(libDir, rel);
                if (!absolute.startsWith(libDir)) {
                    // Defensive: never drop an unrelated path on a weird key.
                    continue;
                }
                try {
                    await fs.access(absolute);
                    continue;
                }
                catch {
                    // the record's file is gone — either deleted or moved
                }
                // Deleted vs moved: scan the library for a file with the same name.
                const name = rel.split('/').pop() ?? rel;
                let best = null;
                let bestMtime = 0;
                const visit = async (dir, prefix) => {
                    let entries;
                    try {
                        entries = await fs.readdir(dir, { withFileTypes: true });
                    }
                    catch {
                        return;
                    }
                    for (const entry of entries) {
                        if (entry.name.startsWith('.trash'))
                            continue;
                        const childRel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
                        if (entry.isDirectory()) {
                            await visit(path.join(dir, entry.name), childRel);
                        }
                        else if (entry.name === name) {
                            try {
                                const stat = await fs.stat(path.join(dir, entry.name));
                                if (stat.mtimeMs > bestMtime) {
                                    best = childRel;
                                    bestMtime = stat.mtimeMs;
                                }
                            }
                            catch {
                                // vanished mid-scan
                            }
                        }
                    }
                };
                await visit(libDir, '');
                if (best !== null) {
                    // The file moved (or was re-copied): keep the record under its new path.
                    file.items[best] = { ...file.items[rel], rel: best };
                }
                delete file.items[rel];
            }
        });
    }
    /**
     * Observer half for library mutations: `FileOpsService` reports every moved /
     * deleted path, and the progress store migrates or drops the matching
     * records so the store never keeps ghosts.
     */
    observer() {
        return {
            changed: async (cwd, touched) => {
                const verdict = await this.gate(cwd);
                if (!verdict.ok || touched.length === 0)
                    return;
                await this.reconcile(verdict.canonical, touched);
            },
        };
    }
    /** Merge one patch into a record (status / star / page) and persist it. */
    async upsert(cwd, rel, patch) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok || rel === '')
            return null;
        return this.update(verdict.canonical, (file) => {
            const previous = file.items[rel];
            const next = {
                rel,
                status: patch.status ?? previous?.status ?? 'todo',
                starred: patch.starred ?? previous?.starred ?? false,
                page: typeof patch.page === 'number' && Number.isFinite(patch.page) && patch.page >= 0 ? Math.floor(patch.page) : previous?.page ?? 0,
                backlog: patch.backlog ?? previous?.backlog ?? false,
                updatedAt: Date.now(),
            };
            file.items[rel] = next;
            return next;
        });
    }
}
