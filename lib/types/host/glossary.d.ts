/**
 * Glossary service: a per-workspace term→definition table (cross-article, so
 * one concept is defined once and reused everywhere). Lives in
 * `~/.dsh/storages/dsh-reader/glossary-<hash>.json` (isolated per workspace,
 * same scheme as progress / recommend recall), gated exactly like the other
 * /dsh-reader routes.
 * @module dsh-reader/host/glossary
 */
import { type GlossaryEntry } from '../core/glossary.ts';
import type { WorkspaceGate } from './gate.ts';
/**
 * Workspace-gated glossary store.
 */
export declare class GlossaryService {
    private readonly gate;
    private readonly storageDir;
    /**
     * @param gate - the root gate every call is checked against.
     * @param storageDir - directory holding the per-root JSON files.
     */
    constructor(gate: WorkspaceGate, storageDir?: string);
    private glossaryPath;
    private load;
    private save;
    /** Run one read-modify-write cycle serialised against this workspace's file. */
    private update;
    /** List every glossary entry of one workspace (insertion order). */
    list(cwd: string): Promise<GlossaryEntry[]>;
    /** Insert or replace one term; aliases are normalized. */
    upsert(cwd: string, term: string, definition: string, aliases?: readonly string[]): Promise<GlossaryEntry | null>;
    /** Remove one term; returns whether it existed. */
    remove(cwd: string, term: string): Promise<boolean>;
}
//# sourceMappingURL=glossary.d.ts.map