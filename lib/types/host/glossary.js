/**
 * Glossary service: a per-workspace term→definition table (cross-article, so
 * one concept is defined once and reused everywhere). Lives in
 * `~/.dsh/storages/dsh-reader/glossary-<hash>.json` (isolated per workspace,
 * same scheme as progress / recommend recall), gated exactly like the other
 * /dsh-reader routes.
 * @module dsh-reader/host/glossary
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { normalizeTerm } from "../core/glossary.js";
import { readJsonFile, serializeWrite, writeJsonFile } from "./atomic.js";
import { defaultReaderStorageDir } from "./storage-dir.js";
/**
 * Workspace-gated glossary store.
 */
export class GlossaryService {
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
    glossaryPath(canonicalCwd) {
        const hash = createHash('sha1').update(canonicalCwd).digest('hex').slice(0, 12);
        return path.join(this.storageDir, `glossary-${hash}.json`);
    }
    async load(canonicalCwd) {
        const parsed = await readJsonFile(this.glossaryPath(canonicalCwd));
        return { terms: typeof parsed?.terms === 'object' && parsed.terms !== null ? parsed.terms : {} };
    }
    save(canonicalCwd, file) {
        // best-effort: glossary must never break reading
        return writeJsonFile(this.glossaryPath(canonicalCwd), file).catch(() => { });
    }
    /** Run one read-modify-write cycle serialised against this workspace's file. */
    update(canonicalCwd, mutate) {
        return serializeWrite(this.glossaryPath(canonicalCwd), async () => {
            const file = await this.load(canonicalCwd);
            const result = await mutate(file);
            await this.save(canonicalCwd, file);
            return result;
        });
    }
    /** List every glossary entry of one workspace (insertion order). */
    async list(cwd) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return [];
        const file = await this.load(verdict.canonical);
        return Object.values(file.terms);
    }
    /** Insert or replace one term; aliases are normalized. */
    async upsert(cwd, term, definition, aliases = []) {
        const verdict = await this.gate(cwd);
        const key = normalizeTerm(term);
        if (!verdict.ok || key === '' || definition.trim() === '')
            return null;
        return this.update(verdict.canonical, (file) => {
            const entry = {
                term: term.trim(),
                definition: definition.trim(),
                aliases: aliases.filter((alias) => normalizeTerm(alias) !== '').map((alias) => alias.trim()),
                updatedAt: Date.now(),
            };
            file.terms[key] = entry;
            return entry;
        });
    }
    /** Remove one term; returns whether it existed. */
    async remove(cwd, term) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return false;
        return this.update(verdict.canonical, (file) => {
            const key = normalizeTerm(term);
            const existed = file.terms[key] !== undefined;
            delete file.terms[key];
            return existed;
        });
    }
}
