/**
 * Full-text search panel: queries the host-extracted text of the whole PDF
 * (the same /dsh-reader/text route the AI sidebar uses) and lists every match
 * with a short context snippet and its page. Clicking a result (or the
 * previous / next buttons) focuses the hit through the store's `focusSearch`:
 * the stage jumps to the page and highlights the keyword, so navigating a deep
 * paper feels like the browser's find-in-page. The panel stays open while you
 * walk through the hits.
 * @module dsh-reader/client/components/SearchPanel
 */
import type { LibraryStore } from '../store.ts';
export interface SearchPanelProps {
    store: LibraryStore;
    totalPages: number;
    onClose: () => void;
}
/** The full-text search overlay. */
export declare function SearchPanel({ store, totalPages, onClose }: SearchPanelProps): JSX.Element;
//# sourceMappingURL=SearchPanel.d.ts.map