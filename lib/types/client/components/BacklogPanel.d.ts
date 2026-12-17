/**
 * Backlog panel: the to-read queue (feature G) — every file the user marked
 * "加入待读", ordered by when they added it (most recent last is kept as
 * insertion order). Row actions: open in the reader, mark finished, remove
 * from the queue. The header also shows today's active reading minutes, the
 * same measure the reader's "今日 N 分钟" badge uses.
 * @module dsh-reader/client/components/BacklogPanel
 */
import type { LibraryStore } from '../store.ts';
export interface BacklogPanelProps {
    store: LibraryStore;
    onClose: () => void;
}
/** To-read queue + today's pace. */
export declare function BacklogPanel({ store, onClose }: BacklogPanelProps): JSX.Element;
//# sourceMappingURL=BacklogPanel.d.ts.map