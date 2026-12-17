/**
 * Reading-time service: appends active-reading milliseconds (per calendar day)
 * to a per-workspace store (`~/.dsh/storages/dsh-reader/readtime-<hash>.json`),
 * same scheme as progress. The client decides WHAT counts (see
 * core/readtime.ts / the client tracker); this service only persists and
 * lists the day buckets.
 * @module dsh-reader/host/readtime
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mergeReadtime } from "../core/readtime.js";
import { readJsonFile, serializeWrite, writeJsonFile } from "./atomic.js";
import { LIBRARY_DIR_NAME } from "./library.js";
import { defaultReaderStorageDir } from "./storage-dir.js";
/**
 * Workspace-gated reading-time store.
 */
export class ReadtimeService {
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
    readtimePath(canonicalCwd) {
        const hash = createHash('sha1').update(canonicalCwd).digest('hex').slice(0, 12);
        return path.join(this.storageDir, `readtime-${hash}.json`);
    }
    async load(canonicalCwd) {
        const parsed = await readJsonFile(this.readtimePath(canonicalCwd));
        return { records: typeof parsed?.records === 'object' && parsed.records !== null ? parsed.records : {} };
    }
    save(canonicalCwd, file) {
        // best-effort: tracking must never break reading
        return writeJsonFile(this.readtimePath(canonicalCwd), file).catch(() => { });
    }
    /** Run one read-modify-write cycle serialised against this workspace's file. */
    update(canonicalCwd, mutate) {
        return serializeWrite(this.readtimePath(canonicalCwd), async () => {
            const file = await this.load(canonicalCwd);
            const result = await mutate(file);
            await this.save(canonicalCwd, file);
            return result;
        });
    }
    /** Read all readtime records of one workspace. */
    async list(cwd) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return {};
        const file = await this.load(verdict.canonical);
        return file.records;
    }
    /**
     * Observer half for library mutations: when a file is moved the time spent
     * reading it follows to the new path (the record is about the document, not
     * its old location); when it is deleted the record is dropped so the stats
     * never count ghosts.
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
    /**
     * Reconcile records against the library after a mutation: the touched rel
     * path is gone by definition (moved or deleted), so its record either
     * migrates to a same-name file found in the library or is dropped.
     */
    async reconcile(canonicalCwd, touched) {
        const libDir = path.join(canonicalCwd, LIBRARY_DIR_NAME);
        await this.update(canonicalCwd, async (file) => {
            for (const rel of Object.keys(file.records)) {
                const name = rel.split('/').pop() ?? rel;
                if (!touched.some((target) => (target.split('/').pop() ?? target) === name))
                    continue;
                const absolute = path.resolve(libDir, rel);
                try {
                    await fs.access(absolute);
                    continue; // the touched path was only a copy destination; record is fine
                }
                catch {
                    // gone — look for a same-name file elsewhere (the move target)
                }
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
                if (best !== null && best !== rel) {
                    const previous = file.records[rel];
                    file.records[best] = { ...previous, rel: best };
                }
                delete file.records[rel];
            }
        });
    }
    /** Append active-reading ms to one file's calendar-day bucket. */
    async add(cwd, rel, date, ms) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok || rel === '')
            return null;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
            return null;
        if (!Number.isFinite(ms) || ms < 0)
            return null;
        return this.update(verdict.canonical, (file) => {
            const record = mergeReadtime(file.records, rel, date, Math.round(ms), Date.now());
            file.records[rel] = record;
            return record;
        });
    }
}
