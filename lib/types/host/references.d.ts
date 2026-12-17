/**
 * References extraction service: pulls the tail of a library PDF's text layer
 * (references live at the end), locates the References/Bibliography section,
 * and parses numbered entries into best-effort fields (title / authors / year /
 * venue). When no standard heading is found (scanned / oddly structured PDFs)
 * it falls back to the first numbered-entry line as the slice point. Entries
 * that carry an arXiv id can also be downloaded straight into library/tmp/.
 *
 * Parsing heuristics are pure (core/references.ts); this service only does
 * the workspace-gated pdf.js extraction + the tmp download.
 * @module dsh-reader/host/references
 */
import type { ReaderEnvelope } from '../core/types.ts';
import { type ReferenceEntry, type ReferenceList } from '../core/references.ts';
import type { LibraryService } from './library.ts';
import { type WorkspaceGate } from './gate.ts';
/** One reference download result, mirroring the recommend pick-result shape. */
export interface ReferenceDownloadResult {
    index: number;
    downloadedPath: string | null;
    skippedReason: string | null;
}
/**
 * Workspace-gated references extraction + per-entry tmp download for one
 * library PDF.
 */
export declare class ReferencesService {
    private readonly library;
    private readonly gate?;
    constructor(library: LibraryService, gate?: WorkspaceGate | undefined);
    /** Extract a PDF's reference list (gated, tail pages only, disk-cached). */
    extract(cwd: string, pdf: string): Promise<ReaderEnvelope<ReferenceList>>;
    /**
     * Current (mtimeMs, size) of one library PDF, or null when it cannot be
     * stat'ed. A null fingerprint just disables the cache for this call — an
     * un-cacheable extraction still has to work.
     */
    private fingerprintOf;
    /**
     * Download one reference's PDF into library/tmp/ when its entry carries an
     * arXiv id (the only case we can fetch by id with no external API). Safe:
     * gate-checked, path-escape-checked, PDF-magic-verified, tmp/-scoped —
     * same convention as the find-papers downloads.
     */
    downloadOne(cwd: string, entry: ReferenceEntry): Promise<ReaderEnvelope<ReferenceDownloadResult>>;
}
//# sourceMappingURL=references.d.ts.map