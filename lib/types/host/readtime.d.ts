/**
 * Reading-time service: appends active-reading milliseconds (per calendar day)
 * to a per-workspace store (`~/.dsh/storages/dsh-reader/readtime-<hash>.json`),
 * same scheme as progress. The client decides WHAT counts (see
 * core/readtime.ts / the client tracker); this service only persists and
 * lists the day buckets.
 * @module dsh-reader/host/readtime
 */
import { type ReadtimeRecord } from '../core/readtime.ts';
import type { WorkspaceGate } from './gate.ts';
/**
 * Workspace-gated reading-time store.
 */
export declare class ReadtimeService {
    private readonly gate;
    private readonly storageDir;
    /**
     * @param gate - the root gate every call is checked against.
     * @param storageDir - directory holding the per-root JSON files.
     */
    constructor(gate: WorkspaceGate, storageDir?: string);
    private readtimePath;
    private load;
    private save;
    /** Run one read-modify-write cycle serialised against this workspace's file. */
    private update;
    /** Read all readtime records of one workspace. */
    list(cwd: string): Promise<Record<string, ReadtimeRecord>>;
    /**
     * Observer half for library mutations: when a file is moved the time spent
     * reading it follows to the new path (the record is about the document, not
     * its old location); when it is deleted the record is dropped so the stats
     * never count ghosts.
     */
    observer(): {
        changed(cwd: string, touched: readonly string[]): Promise<void>;
    };
    /**
     * Reconcile records against the library after a mutation: the touched rel
     * path is gone by definition (moved or deleted), so its record either
     * migrates to a same-name file found in the library or is dropped.
     */
    private reconcile;
    /** Append active-reading ms to one file's calendar-day bucket. */
    add(cwd: string, rel: string, date: string, ms: number): Promise<ReadtimeRecord | null>;
}
//# sourceMappingURL=readtime.d.ts.map