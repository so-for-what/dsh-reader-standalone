/**
 * In-place PDF annotation service: writes highlight / underline / text-comment
 * annotations directly into the PDF file (single-file, reversible via delete),
 * instead of keeping sidecar files. Writes are workspace-gated and atomic.
 * @module dsh-reader/host/annotate
 */
import type { AnnotationKind, PdfAnnotationView, ReaderEnvelope } from '../core/types.ts';
import { type WorkspaceGate } from './gate.ts';
/** One annotation to write into the PDF. */
export interface PdfAnnotationInput {
    /** 1-based page. */
    page: number;
    kind: AnnotationKind;
    /** Opaque client-generated id, stored as the PDF annotation /NM name. */
    id: string;
    /** Bounding box in PDF space [x0, y0, x1, y1]. */
    rect: [number, number, number, number];
    /** Highlight/underline quad points (8 numbers, counter-clockwise). */
    quadpoints?: number[];
    /** Comment text (text annotations only). */
    comment?: string;
    /** Selected source text (highlight/underline only), stored as /Contents. */
    quote?: string;
    /** Hex color for highlight/underline ('#RRGGBB'); falls back to the kind default. */
    color?: string;
}
/**
 * Workspace-gated in-place annotation access.
 */
export declare class AnnotateService {
    private readonly gate;
    constructor(gate: WorkspaceGate);
    /** Resolve the pdf path, gated and traversal-checked. */
    private resolve;
    /** Read one PDF document (throws on missing file). */
    private loadDocument;
    /** Write one annotation into the PDF and save it in place. */
    add(cwd: string, pdf: string, input: PdfAnnotationInput): Promise<ReaderEnvelope<{
        id: string;
        savedAt: number;
    }>>;
    /** Update the /Contents text of one annotation (keeps position/mark intact). */
    update(cwd: string, pdf: string, id: string, contents: string): Promise<ReaderEnvelope<{
        updated: boolean;
        savedAt: number;
    }>>;
    /** Remove the annotation with the given /NM id and save the PDF in place. */
    remove(cwd: string, pdf: string, id: string): Promise<ReaderEnvelope<{
        removed: boolean;
        savedAt: number;
    }>>;
    /** List every annotation across all pages. */
    list(cwd: string, pdf: string): Promise<ReaderEnvelope<PdfAnnotationView[]>>;
}
//# sourceMappingURL=annotate.d.ts.map