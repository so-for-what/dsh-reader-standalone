/**
 * References panel: shows the parsed reference list of the open PDF, plus a
 * “cited by” tab tracking downstream — who cites this paper. Beyond browsing,
 * the references tab lets you:
 *   - 快速筛选: a live filter box narrows the list by title / author / venue
 *     / year so the handful of refs relevant to you surface instantly;
 *   - 下载: entries carrying an arXiv id can be downloaded straight into
 *     library/tmp/ (same naming convention as find-papers);
 *   - 在线打开 / 复制 BibTeX / 找相似: Scholar search, deterministic BibTeX,
 *     and feeding a title into the recommender, as before.
 * The cited-by tab answers “who cites this paper”:
 *   - 库内被引: free / offline — reverse edges of the in-library citation
 *     graph (the citing paper's reference text matched this title), each row
 *     opens the citing PDF in the reader;
 *   - 全网被引: optional / networked — an OpenAlex lookup (free, no key)
 *     locates this paper by title (confidence-checked) and lists the open-web
 *     works that cite it, each row opens online or seeds “find papers”.
 * When no "References" heading is found (scanned / unstructured PDFs) the host
 * still recovers a numbered list via a fallback heuristic and the panel says
 * which mode it used.
 * @module dsh-reader/client/components/ReferencesPanel
 */
import type { LibraryStore } from '../store.ts';
export interface ReferencesPanelProps {
    store: LibraryStore;
    /** The rel path of the open PDF. */
    pdf: string;
    onClose: () => void;
}
/** The open PDF's reference list + cited-by, one action button set per entry. */
export declare function ReferencesPanel({ store, pdf, onClose }: ReferencesPanelProps): JSX.Element;
//# sourceMappingURL=ReferencesPanel.d.ts.map