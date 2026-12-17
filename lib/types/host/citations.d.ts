/**
 * Citation graph service: walks every PDF in the workspace library, extracts
 * each one's reference list (the same ReferencesService the references panel
 * uses), and matches references against the other in-library papers' titles
 * to draw a "who cites whom" graph. No network calls — the data comes straight
 * from the PDF reference text (feature F).
 * @module dsh-reader/host/citations
 */
import type { CiteGraph } from '../core/citations.ts';
import type { ReaderEnvelope } from '../core/types.ts';
import type { WorkspaceGate } from './gate.ts';
import type { ReferencesService } from './references.ts';
/**
 * Workspace-gated citation graph.
 */
export declare class CitationService {
    private readonly gate;
    private readonly references;
    constructor(gate: WorkspaceGate, references: ReferencesService);
    /** Recursively list every PDF under a library root. */
    private walkPdfs;
    /** Build the whole-library citation graph (best-effort per PDF). */
    build(cwd: string): Promise<ReaderEnvelope<CiteGraph>>;
}
//# sourceMappingURL=citations.d.ts.map