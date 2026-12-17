/**
 * Research map panel (领域追溯): the "what did my reading time go INTO" view.
 *
 * Three blocks, all derived from the same two stores at render time — the
 * readtime file (per-document per-day ms) joined with the research-map file
 * (rel→question links). Nothing here mutates reading history; retagging only
 * rewrites the mapping, so the timeline can always be recomputed.
 *
 * - **Timeline**: weekly minutes per fixed anchor (SVG stacked bars). Anchors
 *   never churn, so the rows stay comparable across months.
 * - **Leaderboard**: one row per research question with total time, paper
 *   count, supports share and a cooldown badge (21 days without reading).
 * - **Migration**: last 30d vs the prior 30d per anchor — "which direction did
 *   I drift away from".
 * Plus drill-down (a question's papers, most-read first) and a tagging form so
 * a paper can be linked to a question without touching the JSON by hand.
 * @module dsh-reader/client/components/ResearchMapPanel
 */
import type { LibraryStore } from '../store.ts';
export interface ResearchMapPanelProps {
    store: LibraryStore;
    onClose: () => void;
}
/** Research map: field timeline + question leaderboard + attention shift. */
export declare function ResearchMapPanel({ store, onClose }: ResearchMapPanelProps): JSX.Element;
//# sourceMappingURL=ResearchMapPanel.d.ts.map