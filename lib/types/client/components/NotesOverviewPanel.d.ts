/**
 * Notes-by-article view: a floating panel that aggregates every markdown note
 * in the library (`<article>.summary.md`, `<article>.annotations.md`, and
 * same-dir `评价.md`) under its article, plus unlinked notes. Clicking an
 * article or a note opens it in the reader stage. Pure client-side — it scans
 * the library recursively (reusing the list route) and groups by filename
 * conventions, no new host endpoint.
 * @module dsh-reader/client/components/NotesOverviewPanel
 */
import type { LibraryStore } from '../store.ts';
export interface NotesOverviewPanelProps {
    store: LibraryStore;
    onClose: () => void;
}
/** Notes grouped by their article, in a resizable/fullscreen floating panel. */
export declare function NotesOverviewPanel({ store, onClose }: NotesOverviewPanelProps): JSX.Element;
//# sourceMappingURL=NotesOverviewPanel.d.ts.map