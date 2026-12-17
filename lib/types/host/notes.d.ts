/**
 * Summary service: persists the AI-generated markdown summary of a PDF's
 * in-place annotations to `<pdf>.summary.md`. Annotations themselves now live
 * inside the PDF (see annotate.ts); this file only owns the summary sidecar.
 * Writes are gated like the read routes — only inside the workspace's library
 * directory.
 * @module dsh-reader/host/notes
 */
import type { NotesSaveResult, PdfAnnotationView, ReaderEnvelope } from '../core/types.ts';
import { type WorkspaceGate } from './gate.ts';
/**
 * Build the markdown export for a PDF's annotations, grouped by page then in
 * insertion order. Highlights/underlines carry their selected quote; comments
 * carry their note text. Emits a stable header with the source pdf basename.
 */
export declare function buildAnnotationsMarkdown(pdfName: string, annotations: PdfAnnotationView[]): string;
/**
 * Workspace-gated summary access for one library PDF.
 */
export declare class NotesService {
    private readonly gate;
    constructor(gate: WorkspaceGate);
    /** Resolve the pdf + summary paths, gated and traversal-checked. */
    private resolve;
    /** Persist a generated summary to `<pdf>.summary.md`. */
    writeSummary(cwd: string, pdf: string, markdown: string): Promise<ReaderEnvelope<NotesSaveResult>>;
    /** Persist an annotation export to `<pdf>.annotations.md`. */
    writeExport(cwd: string, pdf: string, markdown: string): Promise<ReaderEnvelope<NotesSaveResult>>;
}
//# sourceMappingURL=notes.d.ts.map