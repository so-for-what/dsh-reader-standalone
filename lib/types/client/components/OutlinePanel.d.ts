/**
 * Outline panel: renders the PDF's document outline (bookmarks) from pdf.js
 * `getOutline()` and jumps to the target page on click. When the PDF carries
 * no embedded bookmarks (common for exported papers), it falls back to the
 * host's auto-outline route, which heuristically detects section headings from
 * font sizes — so navigation still works on bookmark-less PDFs. Page
 * navigation goes through the library store's `goToPage`, so the panel is
 * decoupled from the renderer (single-page or continuous-scroll).
 * @module dsh-reader/client/components/OutlinePanel
 */
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { LibraryStore } from '../store.ts';
export interface OutlinePanelProps {
    store: LibraryStore;
    doc: PDFDocumentProxy;
    /** Close the panel (parent owns the overlay state). */
    onClose: () => void;
}
/** The document-outline viewer (embedded bookmarks, then auto-extraction). */
export declare function OutlinePanel({ store, doc, onClose }: OutlinePanelProps): JSX.Element;
//# sourceMappingURL=OutlinePanel.d.ts.map