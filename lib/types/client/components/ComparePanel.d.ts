/**
 * Compare panel: read 2..4 PDFs side by side (one column each, same page
 * number synchronized) and fill a 方法/实验/贡献/局限 dimension table — each
 * cell is free text you can type, or one click to have the AI complete it
 * from the paper's full text (reuses the reader's template ask route). The
 * finished table can be copied as markdown or saved into `library/对比/`.
 *
 * Rendering reuses the reader's own PdfPage surface (canvas + text layer) in
 * read-only mode: armed=true, no comments, no selection/annotation wiring, so
 * the columns stay lightweight and safe.
 * @module dsh-reader/client/components/ComparePanel
 */
import type { LibraryStore } from '../store.ts';
export interface ComparePanelProps {
    store: LibraryStore;
    onClose: () => void;
}
/** Side-by-side paper comparison + AI-filled dimension table. */
export declare function ComparePanel({ store, onClose }: ComparePanelProps): JSX.Element;
//# sourceMappingURL=ComparePanel.d.ts.map