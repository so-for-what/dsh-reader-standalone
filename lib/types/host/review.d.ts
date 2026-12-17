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
import type { ReaderEnvelope, ReviewSyncReport } from '../core/types.ts';
import type { FileOpObserver, MarkdownTransformer } from './files.ts';
import type { WorkspaceGate } from './gate.ts';
/** The review-index maintenance service. */
export declare class ReviewIndexService {
    private readonly gate;
    constructor(gate: WorkspaceGate);
    /** The change observer `FileOpsService` calls after every mutation. */
    observer(): FileOpObserver;
    /**
     * The pre-write transform `FileOpsService` applies to markdown saves.
     *
     * Only the index file itself is touched, and only its verdict halves: a save
     * of `正式/评价.md` carrying a new 价值总表 cell or 详评 bullet comes back with
     * the other side already filled in. Any other markdown is passed through
     * byte for byte.
     */
    transformer(): MarkdownTransformer;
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
    recordDownload(cwd: string, rel: string, meta?: {
        title?: string;
        source?: string;
    }): Promise<void>;
    /**
     * Give a just-filed paper its real title.
     *
     * Promotion derives the entry from the filename (that is all a file operation
     * knows); the recommender knows the actual title, so it is applied here rather
     * than left as a filename-shaped guess. This works only because the entry is
     * identified by its link — never by the text inside it.
     */
    retitle(cwd: string, rel: string, title: string): Promise<void>;
    /**
     * Reconcile the index governing each touched path.
     *
     * Both the old and the new location of a mutation arrive here, so a move is
     * seen as "left this index, joined that one" without the caller having to
     * describe which is which.
     */
    syncPaths(cwd: string, touched: readonly string[]): Promise<void>;
    /**
     * Reconcile one directory on demand (the reader's "sync the index" action).
     *
     * Unlike the automatic pass this one reports what it did — including the
     * entries it dropped — so a manual sync is never a silent rewrite of the
     * operator's document.
     */
    syncDirectory(cwd: string, dirRel: string): Promise<ReaderEnvelope<ReviewSyncReport>>;
    /** The library root of a workspace, or null when the gate refuses it. */
    private libraryRoot;
    /** Every ancestor directory of a path, nearest first ('' = library root). */
    private static ancestorDirs;
    /** The index governing a path, or null when nothing indexes it. */
    private ownerIndexOf;
    /** The index a directory itself carries, or null when it carries none. */
    private indexOwnerOfDirectory;
    /** Whether a path exists. */
    private exists;
    /** Whether a path is a directory (a missing path guesses from its name). */
    private isDirectory;
    /** The entry for a downloaded file (title from the candidate, else the name). */
    private entryForFile;
    /** Read an index file, or the template when it does not exist yet. */
    private readIndex;
    /** Atomic write: temp file in the same directory, then rename. */
    private writeIndex;
    /**
     * The items a directory's index must describe: its article folders and the
     * PDFs sitting directly in it. Notes, READMEs, the index itself and the
     * reader's generated directories are not articles.
     */
    private listItems;
    /** Bring one directory's index in line with the files beside it. */
    private reconcile;
}
//# sourceMappingURL=review.d.ts.map