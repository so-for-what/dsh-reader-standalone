/**
 * Citation graph panel: draws the library-wide "who cites whom" graph as an
 * SVG — papers as nodes on a circle, citation edges as chords (feature F). The
 * data comes from the host, which reads each PDF's reference text (no external
 * API). Clicking a node opens the paper in the reader; below the canvas an
 * edge list shows every citation.
 * @module dsh-reader/client/components/CitationGraphPanel
 */
import type { LibraryStore } from '../store.ts';
export interface CitationGraphPanelProps {
    store: LibraryStore;
    onClose: () => void;
}
/** SVG citation graph panel. */
export declare function CitationGraphPanel({ store, onClose }: CitationGraphPanelProps): JSX.Element;
//# sourceMappingURL=CitationGraphPanel.d.ts.map