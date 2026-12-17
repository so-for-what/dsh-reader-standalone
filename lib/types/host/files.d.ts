/**
 * In-place library file operations: move / copy / recycle-bin remove /
 * permanent expunge / markdown write. All writes are workspace-gated through
 * the same WorkspaceGate as the read paths, and path traversal is rejected.
 * Deletion is soft by default: files move into `library/.trash/` (relative
 * structure preserved, timestamp de-duplicated); permanent expunge is only
 * allowed on paths inside `.trash/`, so a mis-click can never destroy a
 * formal document with no way back.
 * @module dsh-reader/host/files
 */
import { FORMAL_DIR_NAME, STAGING_DIR_NAME, TRASH_DIR_NAME } from '../core/library-layout.ts';
import type { ReaderEnvelope } from '../core/types.ts';
import { type WorkspaceGate } from './gate.ts';
export { FORMAL_DIR_NAME, STAGING_DIR_NAME, TRASH_DIR_NAME };
/**
 * Observer for library mutations.
 *
 * The collaborator is deliberately a plain callback object rather than a
 * service import: this module owns the file semantics, and the review index
 * (the only current subscriber) has to be able to watch without the two
 * modules importing each other. A throwing observer must never fail the file
 * operation it follows, so the caller guards every call.
 */
export interface FileOpObserver {
    /**
     * One library mutation finished.
     * @param cwd - the workspace the operation ran in.
     * @param touched - every rel path the operation affected (old AND new), so
     *   the observer can reconcile each governing index once.
     */
    changed(cwd: string, touched: readonly string[]): Promise<void> | void;
}
/**
 * Hook for rewriting markdown *before* it lands on disk.
 *
 * The review index keeps two copies of the same one-line verdict (the 价值总表
 * cell and the 详评 bullet), and the copy has to happen on the save that carries
 * the edit — otherwise the document the operator just saved would come back
 * different from what he typed a moment later, or (worse) the other side would
 * win on the next automatic pass. So the transform runs before the write, and
 * the write persists its result; the save therefore carries the sync.
 *
 * Contract: a transformer may only rewrite text it understands, must be
 * idempotent, and a throwing transformer leaves the content untouched.
 */
export interface MarkdownTransformer {
    /**
     * @param cwd - the workspace being written in.
     * @param rel - library-relative path of the file.
     * @param content - the text the caller asked to store.
     * @param previous - the text currently on disk ('' when the file is new), so
     *   a whole-file save can be diffed to find out *which* half the operator
     *   actually edited — a textarea carries no such information by itself.
     * @returns the text to actually store (the input when it does not apply).
     */
    transform(cwd: string, rel: string, content: string, previous: string): string | Promise<string>;
}
export type FileOpResult = {
    /** The new/effective relative path after the operation ('' when none). */
    path: string;
};
/**
 * Make a *derived* name usable as a folder on the filesystem we run on.
 * Only Windows needs this, and only because a library can arrive from a
 * Linux/WSL machine where `:` or a trailing dot in a title was perfectly
 * legal: `Foo..pdf` → folder `Foo.` would fail, and `Foo: Bar` cannot be
 * created at all. Pass-through on every other platform.
 */
export declare function safeFolderName(name: string, platform?: NodeJS.Platform): string;
/**
 * Workspace-gated in-place file operations for one library.
 */
export declare class FileOpsService {
    private readonly gate;
    private readonly transformer?;
    private readonly observers;
    constructor(gate: WorkspaceGate, observer?: FileOpObserver | readonly FileOpObserver[], transformer?: MarkdownTransformer | undefined);
    /**
     * Tell the observer what changed, best-effort.
     *
     * The file operation has already succeeded: index maintenance is a
     * convenience, and a broken index write must never make a successful move or
     * delete look like a failure to the user.
     */
    private notify;
    /** Resolve a rel path inside the library root ('' = root), rejecting escapes. */
    private resolve;
    /** Whether a rel path lives inside the recycle bin. */
    private isInTrash;
    /** A destroyable unique rel path inside the trash (keeps the relative structure). */
    private trashTarget;
    /** Move a file or directory into another directory inside the library. */
    move(cwd: string, src: string, dstDir: string): Promise<ReaderEnvelope<FileOpResult>>;
    /** Copy a file or directory into another directory inside the library. */
    copy(cwd: string, src: string, dstDir: string): Promise<ReaderEnvelope<FileOpResult>>;
    /**
     * Promote an item out of the staging area (`tmp/`) into its own per-article
     * folder under the formal archive (`正式/`), following the library layout
     * convention: the folder is named after the item basename (extension
     * stripped for files), so `tmp/foo-2607.12345.pdf` becomes
     * `正式/foo-2607.12345/foo-2607.12345.pdf`; a directory moves in whole.
     * The staging area's own README.md is never promoted, and the destination
     * folder must not already exist (the convention always creates a fresh one).
     */
    promote(cwd: string, rel: string): Promise<ReaderEnvelope<FileOpResult>>;
    /** Move a file or directory into the library recycle bin (soft delete). */
    remove(cwd: string, rel: string): Promise<ReaderEnvelope<FileOpResult>>;
    /** Permanently delete a trashed file or directory (trash-only). */
    expunge(cwd: string, rel: string): Promise<ReaderEnvelope<FileOpResult>>;
    /** Write markdown text into a library file (atomic, md-only). */
    writeText(cwd: string, rel: string, content: string): Promise<ReaderEnvelope<FileOpResult>>;
}
//# sourceMappingURL=files.d.ts.map