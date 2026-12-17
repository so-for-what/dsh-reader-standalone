/**
 * Reading statistics panel: library scale, progress distribution, recent
 * activity, total annotations, and a topic distribution approximated by
 * top-level directories. Pure client-side — it scans the library, reads the
 * per-workspace progress records from the store, and fetches each PDF's
 * annotation count asynchronously (best effort, so the panel renders before
 * the counts land).
 * @module dsh-reader/client/components/StatsPanel
 */
import type { LibraryStore } from '../store.ts';
export interface StatsPanelProps {
    store: LibraryStore;
    onClose: () => void;
}
/** Reading statistics in a resizable/fullscreen floating panel. */
export declare function StatsPanel({ store, onClose }: StatsPanelProps): JSX.Element;
//# sourceMappingURL=StatsPanel.d.ts.map