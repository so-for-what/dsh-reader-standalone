/**
 * PDF stage: renders every page of the open PDF as a continuous scrolling
 * column of `PdfPage` surfaces (each carrying its own canvas + TextLayer +
 * annotation pins + optimistic highlight overlay). Pages are lazy-loaded with
 * an IntersectionObserver (armed only when near the viewport), share one
 * effective scale, and navigation (prev / next / outline / search / note-jump)
 * scrolls the target page into view instead of repainting a single page. A
 * mouse-up selection is split across every involved page: each page's own text
 * layer yields its PDF-space geometry and quote, so a cross-page highlight /
 * underline writes one annotation per page, and a comment anchors to the
 * starting page only.
 * @module dsh-reader/client/components/PdfStage
 */
import type { LibraryStore } from '../store.ts';
export interface PdfStageProps {
    store: LibraryStore;
    /** Open the AI assistant popup (translate / explain / ask). */
    onOpenAi: () => void;
    /** Open the “find similar papers” seeded with the current PDF's title. */
    onFindSimilar?: () => void;
}
/** The PDF page stage (continuous-scroll pages + selection toolbar). */
export declare function PdfStage({ store, onOpenAi, onFindSimilar }: PdfStageProps): JSX.Element;
//# sourceMappingURL=PdfStage.d.ts.map