/**
 * Knowledge-base panel: shows every article's aggregated notes (summary /
 * annotations / review) grouped by article, offers "只在已读论文里提问" — an
 * ask mode restricted to the notes of papers the user has actually read
 * (status reading/done) — and one-click generation of a local knowledge base
 * markdown into `library/知识库/README.md` (feature C).
 * @module dsh-reader/client/components/KnowledgePanel
 */
import type { LibraryStore } from '../store.ts';
export interface KnowledgePanelProps {
    store: LibraryStore;
    onClose: () => void;
}
/** Knowledge accretion panel (C). */
export declare function KnowledgePanel({ store, onClose }: KnowledgePanelProps): JSX.Element;
//# sourceMappingURL=KnowledgePanel.d.ts.map