/**
 * Per-workspace reading progress store: every readable library file (pdf / md)
 * keeps a status (unread / reading / finished), a star, and the last-read page
 * for PDFs. Records live in `~/.dsh/storages/dsh-reader/progress-<hash>.json`
 * (isolated per workspace, same scheme as the recommend recall), so opening a
 * paper in a later session can jump straight back to where you left off.
 * @module dsh-reader/host/progress
 */
import type { ReaderProgress, ReaderReadStatus } from '../core/types.ts';
import type { WorkspaceGate } from './gate.ts';
/** An updatable slice of one progress record. */
export interface ProgressPatch {
    status?: ReaderReadStatus;
    starred?: boolean;
    page?: number;
    backlog?: boolean;
}
/** Reading-progress service (workspace-gated, per-workspace persistence). */
export declare class ProgressService {
    private readonly gate;
    private readonly storageDir;
    /**
     * @param gate - the root gate every call is checked against.
     * @param storageDir - directory holding the per-root JSON files.
     */
    constructor(gate: WorkspaceGate, storageDir?: string);
    private progressPath;
    private load;
    private save;
    /** Run one read-modify-write cycle serialised against this workspace's file. */
    private update;
    /** Read all progress records of one workspace. */
    list(cwd: string): Promise<Record<string, ReaderProgress>>;
    /**
     * Lazily reconcile one workspace's records against the library files: drop
     * entries whose file no longer exists, and migrate entries whose file moved
     * (a same-name file elsewhere wins by the most recent mtime). The caller
     * tells us which rel paths changed so the scan is cheap.
     */
    private reconcile;
    /**
     * Observer half for library mutations: `FileOpsService` reports every moved /
     * deleted path, and the progress store migrates or drops the matching
     * records so the store never keeps ghosts.
     */
    observer(): {
        changed(cwd: string, touched: readonly string[]): Promise<void>;
    };
    /** Merge one patch into a record (status / star / page) and persist it. */
    upsert(cwd: string, rel: string, patch: ProgressPatch): Promise<ReaderProgress | null>;
}
//# sourceMappingURL=progress.d.ts.map