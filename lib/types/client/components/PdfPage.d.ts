/**
 * PdfPage: one page surface in the reader. Unlike the original monolith, this
 * component owns exactly one page's canvas + text layer + annotation pin layer
 * + optimistic highlight layer, and reports its DOM/geometry back to the parent
 * through a PageHandle so the parent can compute selection geometry, scroll to
 * marks, and know which page a mouse-up happened on.
 * @module dsh-reader/client/components/PdfPage
 */
import { type PDFDocumentProxy } from 'pdfjs-dist';
import type { PdfAnnotationView } from '../../core/types.ts';
/** Geometry the parent uses for selection mapping and mark scrolling. */
export interface PageHandle {
    page: number;
    canvas: HTMLCanvasElement;
    textLayer: HTMLDivElement;
    viewport: {
        width: number;
        height: number;
        scale: number;
    };
}
/** One optimistic mark waiting for the PDF write (painted over the canvas). */
export interface PendingMark {
    key: string;
    kind: 'highlight' | 'underline';
    rect: [number, number, number, number];
    color: string;
}
export interface PdfPageProps {
    page: number;
    doc: PDFDocumentProxy;
    scale: number;
    docVersion: number;
    /** Comment annotations of this page (drives the pin layer). */
    comments: PdfAnnotationView[];
    /** Optimistic marks of this page (drives the highlight overlay). */
    pendingMarks: PendingMark[];
    /** False until the IntersectionObserver arms the page for heavy work. */
    armed: boolean;
    /**
     * Page 1's intrinsic size (PDF units, scale 1), used to reserve this page's
     * slot before it is armed. Without it a slot must call `getPage()` to learn
     * its own height, and pdf.js resolves that by fetching the page's objects —
     * measuring all 15 pages of a 31 MB paper up front pulled ~18 MB before the
     * first pixel appeared. Pages other than the first therefore reserve space
     * from page 1's shape and only measure themselves once armed.
     */
    fallbackSize?: {
        width: number;
        height: number;
    } | null;
    /** A drag-box rectangle (CSS px, relative to this page slot) to paint. */
    boxOverlay?: {
        x: number;
        y: number;
        width: number;
        height: number;
    } | null;
    /** Report / withdraw this page's handle as DOM + geometry change. */
    onRegister: (page: number, handle: PageHandle) => void;
    onUnregister: (page: number) => void;
    onOpenComment: (annotation: PdfAnnotationView) => void;
    /** Fired with this page's raw text items after a successful render pass. */
    onRendered: (page: number, items: Array<{
        str: string;
        hasEOL?: boolean;
    }>) => void;
}
/** One PDF page surface. */
export declare function PdfPage({ page, doc, scale, docVersion, comments, pendingMarks, armed, fallbackSize, boxOverlay, onRegister, onUnregister, onOpenComment, onRendered, }: PdfPageProps): JSX.Element;
//# sourceMappingURL=PdfPage.d.ts.map