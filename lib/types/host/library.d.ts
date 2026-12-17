/**
 * Library filesystem service: the workspace-gated directory listing and PDF
 * byte serving behind /dsh-reader. The browsable area is the `library/`
 * subdirectory of the requesting workspace cwd — never arbitrary host paths.
 * @module dsh-reader/host/library
 */
import type { LibraryFile, LibraryListing, ReaderEnvelope } from '../core/types.ts';
import { type WorkspaceGate } from './gate.ts';
/** Subdirectory of a workspace that the reader browses. */
export declare const LIBRARY_DIR_NAME = "library";
/**
 * An opened library file, ready to be streamed without buffering it whole.
 * Produced by `LibraryService.openFile`; the path is already gate-checked.
 */
export interface LibraryFileHandle {
    /** Absolute path on disk, safe to open (gate already ran). */
    path: string;
    /** Size in bytes as of the moment it was opened. */
    size: number;
    /**
     * Modification time as of the same moment.
     *
     * Carried so the byte route can mint an ETag without a second `stat`; the
     * annotation write-back replaces the file and bumps this, which is exactly
     * what makes a returning reader's revalidation miss and refetch.
     */
    mtimeMs: number;
    /** Content type for the byte response. */
    mime: string;
}
/**
 * Workspace-gated library access.
 */
export declare class LibraryService {
    private readonly gate;
    constructor(gate: WorkspaceGate);
    /** Canonical library root for a workspace cwd (joins `library/`). */
    private libraryRoot;
    /** Resolve a rel path inside the library root, rejecting escapes. */
    private resolveInside;
    /** List one directory (rel path; '' = library root). */
    list(cwd: string, rel?: string): Promise<ReaderEnvelope<LibraryListing>>;
    /**
     * Gate + resolve + extension check, shared by `readFile` and `openFile`.
     * Stops at `stat`, so a caller that only needs the size never reads the body.
     */
    private resolveReadable;
    /** Read one PDF's bytes (rel path relative to the library root). */
    readFile(cwd: string, rel: string): Promise<ReaderEnvelope<LibraryFile>>;
    /**
     * Open one library file **without reading it**, for ranged byte serving.
     *
     * Why this exists next to `readFile`: a 30 MB paper streamed through a slow
     * link must not be read into memory once per range request. Handing back the
     * resolved path lets the route stream exactly the bytes asked for (PDF.js
     * fetches the xref table plus the pages it is about to show — typically a
     * few hundred KB instead of the whole file).
     *
     * The gate has already run, so the returned path is safe to open.
     *
     * @param cwd - workspace cwd (gated).
     * @param rel - library-relative path.
     * @returns the resolved path alongside what a byte response needs.
     */
    openFile(cwd: string, rel: string): Promise<ReaderEnvelope<LibraryFileHandle>>;
}
//# sourceMappingURL=library.d.ts.map