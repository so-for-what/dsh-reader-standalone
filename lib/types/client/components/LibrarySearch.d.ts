/**
 * Whole-library content search: a search box living at the top of the library
 * tree. Type a description or a few keywords ("大概内容") to search every
 * readable file under the current workspace's `library/` (PDFs + markdown
 * notes). Results open the article and jump to the matching page.
 *
 * The host streams SSE frames: progress while the per-workspace index is
 * lazily built (text extraction + optional AI summaries), then the ranked
 * hits. The AI layer (per-article summaries + a query-time rerank) is on by
 * default and can be toggled off here; the base keyword + character-vector
 * ranking works without it.
 * @module dsh-reader/client/components/LibrarySearch
 */
import type { LibraryStore } from '../store.ts';
/** Whole-library content search widget for the library tree header. */
export declare function LibrarySearch({ store }: {
    store: LibraryStore;
}): JSX.Element;
//# sourceMappingURL=LibrarySearch.d.ts.map