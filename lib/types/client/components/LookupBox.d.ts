/**
 * Clue lookup: “I already know which paper this is.”
 *
 * The recommend panel's main box answers the fuzzy question (“what should I
 * read about X?”) and spends model quota doing it. This box answers the exact
 * question — a title fragment, an arXiv id, a DOI, an author, or a whole
 * reference line pasted from a PDF — and spends none, because the answer is
 * already indexed upstream.
 *
 * The design commitment that shapes the whole component: **the box shows what
 * it understood, live**. Pasting a bibliography line is the fastest way to use
 * this, and it only works if the user can see that `Chi, Xu, Koltun. Learning
 * to See in the Dark. 2018` became “authors + title + year” rather than one
 * long title string. The parsed chips under the input are that contract, and
 * the expanded form lets the user correct one field without re-typing the rest.
 *
 * Parsing/scoring rules live in `core/lookup.ts` (pure, unit-tested); this file
 * is only the view plus the one request.
 * @module dsh-reader/client/components/LookupBox
 */
import type { RecommenderCandidate } from '../../core/types.ts';
export interface LookupBoxProps {
    /** Workspace root; the lookup is refused without it (host gate). */
    root: string;
    /** Open one located paper (already-downloaded local copy or a download). */
    onDownload: (pick: RecommenderCandidate) => void;
    /** Hand a located paper to “find similar” — the natural next step. */
    onFindSimilar: (candidate: RecommenderCandidate) => void;
    /** Open a library-relative path (the “already in the library” case). */
    onOpenLocal: (rel: string) => void;
    /** Whether a download for this candidate id is currently in flight. */
    isDownloading: (candidateId: string) => boolean;
    /** Stop the download batch that contains this candidate. */
    onStopDownload: (candidateId: string) => void;
    /** Recorded download outcome for one candidate (path or refusal reason). */
    statusOf: (candidateId: string) => {
        downloadedPath: string | null;
        skippedReason: string | null;
    } | undefined;
}
/**
 * The clue lookup block: one smart box, an expandable field form, and the
 * result list. Results reuse the panel's candidate card styling but NOT its
 * download/selection machinery — a lookup returns “this is the paper”, usually
 * one row, so per-row actions (download / find similar / open) are what matter.
 */
export declare function LookupBox(props: LookupBoxProps): JSX.Element;
//# sourceMappingURL=LookupBox.d.ts.map