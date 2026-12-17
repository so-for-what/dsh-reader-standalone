/**
 * Markdown stage: viewer + in-place source editor for the `.md` files that
 * live next to the PDFs in the library (reviews / notes). The rendered view
 * shares the reader's MarkdownRenderer (GFM tables, fenced code, KaTeX math,
 * images), while editing stays a raw-source textarea that writes back the
 * markdown source. Selection is forwarded to the library store so the AI
 * sidebar can reuse the same selection quoting as the PDF stage.
 * @module dsh-reader/client/components/MarkdownStage
 */
import type { LibraryStore } from '../store.ts';
export interface MarkdownStageProps {
    store: LibraryStore;
    /** Open the AI assistant popup (translate / explain / ask). */
    onOpenAi: () => void;
}
/** The markdown viewer stage (library .md files). */
export declare function MarkdownStage({ store, onOpenAi }: MarkdownStageProps): JSX.Element;
//# sourceMappingURL=MarkdownStage.d.ts.map