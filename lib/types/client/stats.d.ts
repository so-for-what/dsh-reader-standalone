/**
 * Reading statistics: pure client-side aggregation over the library file list
 * and the per-workspace progress store — no host endpoint needed. Computes
 * library scale, read-progress distribution, recent activity (by progress
 * write time), total annotations (per-PDF counts fed in by the caller, which
 * may arrive async) and a topic distribution approximated by top-level
 * directories.
 * @module dsh-reader/client/stats
 */
import type { ReaderProgress } from '../core/types.ts';
import type { ReadtimeRecord } from '../core/readtime.ts';
import type { OverviewFile } from './notes-overview.ts';
/** One annotation count per PDF rel (counts may arrive asynchronously). */
export type AnnotationCountMap = Record<string, number>;
/** The aggregated numbers one stats panel shows. */
export interface LibraryStats {
    pdfCount: number;
    noteCount: number;
    dirCount: number;
    readDone: number;
    readReading: number;
    readTodo: number;
    starred: number;
    readRecent7d: number;
    readRecent30d: number;
    annotations: number;
    /** Topic distribution: top-level directories by PDF count, best first. */
    topDirs: Array<{
        dir: string;
        count: number;
    }>;
}
/** The first path segment of a rel path ('' when at the root). */
export declare function topDirOf(rel: string): string;
/** Readable files read in the last 7 / 30 days, judged by real reading time. */
export declare function recentByReadtime(records: Readonly<Record<string, ReadtimeRecord>>, nowMs: number): {
    readRecent7d: number;
    readRecent30d: number;
};
/** Aggregated reading statistics over the whole library. */
export declare function computeStats(files: readonly OverviewFile[], progresses: Record<string, ReaderProgress>, annotations: AnnotationCountMap, readtimes?: Record<string, ReadtimeRecord>): LibraryStats;
//# sourceMappingURL=stats.d.ts.map