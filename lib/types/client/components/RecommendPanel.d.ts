/**
 * “Find papers” panel: enter a research need, the recommender pulls candidates
 * from the configured sources (arXiv + Hugging Face Daily Papers), ranks them
 * with a score + one-line Chinese reason each, and you pick exactly which ones
 * get downloaded into `library/tmp/`. The English search phrases are editable
 * above the sources — when they are present they override the auto-translation,
 * so a manual phrase like “tactile representation learning” can pin down the
 * core sub-topic the automatic translation misses. Sources, arXiv categories,
 * time window, candidate count and the auto-translate toggle are configurable
 * here; “another batch” re-runs with the same config but skips every paper
 * already surfaced. Each candidate shows its score, the AI reason, an online
 * arXiv link, and a per-item download button; the footer downloads every
 * checked candidate at once.
 *
 * Two model-facing knobs sit side by side: the scoring model (grouped by
 * provider, because `deepseek-flash` exists on both the school gateway and the
 * official API) and its thinking intensity when the model exposes one.
 *
 * The panel is a **multi-session scratch pad**: several searches stay parked
 * side by side with their own query, config, model and results, so a search
 * that stalls can be stopped and revisited instead of being overwritten. The
 * session store's rules live in `recommend-sessions.ts`; this file is the view.
 * @module dsh-reader/client/components/RecommendPanel
 */
import type { RecommenderCandidate, RecommendPick } from '../../core/types.ts';
import type { LibraryStore } from '../store.ts';
import { type RecommendConfigDraft } from '../recommend-sessions.ts';
/** The persisted slice of one search's config (owned by the session store). */
export type PersistedConfig = RecommendConfigDraft;
/** Split a comma/line separated phrases textarea into trimmed non-empty phrases. */
export declare function splitPhrases(text: string): string[];
/** Map one ranked candidate to a download pick (the metadata the host echoes back). */
export declare function toPick(cand: RecommenderCandidate): RecommendPick;
export interface RecommendPanelProps {
    store: LibraryStore;
    onClose: () => void;
    /** Seed a paper's title and run the search immediately (“find similar”).
     *  `mode: 'precise'` (from a reference citation) runs a single focused round
     *  with richer per-candidate notes instead of the full multi-round search.
     *  `token` changes on every request, which is what lets a second “find
     *  similar” reach a panel that is already open. */
    seed?: {
        title: string;
        mode?: 'search' | 'precise';
        token?: number;
    };
}
/** Article recommender + picker panel (fetch/rank here; download on demand). */
export declare function RecommendPanel({ store, onClose, seed }: RecommendPanelProps): JSX.Element;
//# sourceMappingURL=RecommendPanel.d.ts.map