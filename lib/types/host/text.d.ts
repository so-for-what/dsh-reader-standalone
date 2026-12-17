/**
 * Full-text extraction for the reader's AI sidebar. The browser renders the
 * current page with pdf.js but must not be responsible for pulling whole
 * documents / page ranges into memory to feed the model — the host does that
 * with the same pdf.js library (legacy node build), gated exactly like the
 * other /dsh-reader routes. `getTextContent` extracts the embedded text layer
 * and does not depend on standard-font data, so most PDFs work out of the box.
 * @module dsh-reader/host/text
 */
import type { ReaderEnvelope } from '../core/types.ts';
import type { LibraryService } from './library.ts';
/** Extracted plain text of one continuous page range. */
export interface PdfTextResult {
    /** Total page count of the document (clamped range end). */
    totalPages: number;
    /** The concatenated plain text, one block per page. */
    text: string;
}
export declare function loadPdfJs(): Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>;
/**
 * Workspace-gated full-text extraction for one library PDF.
 */
export declare class TextService {
    private readonly library;
    constructor(library: LibraryService);
    /** Extract a 1-based inclusive page range (from ≤ to). */
    extract(cwd: string, pdf: string, from: number, to: number): Promise<ReaderEnvelope<PdfTextResult>>;
}
/** Extract a 1-based inclusive page range (from ≤ to). **/
//# sourceMappingURL=text.d.ts.map