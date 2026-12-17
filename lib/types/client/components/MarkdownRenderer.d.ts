/**
 * MarkdownRenderer: React surface for the reader's markdown rendering core
 * (see markdown-core.ts). Renders streamed AI answers and library `.md` files
 * with GFM tables, fenced code, lists, quotes, links, images and KaTeX math,
 * and injects the KaTeX stylesheet once at first use.
 *
 * Copying always operates on the markdown source (the copy buttons copy the
 * raw text), so nothing is lost when a rendered answer is re-pasted elsewhere.
 * @module dsh-reader/client/components/MarkdownRenderer
 */
export interface MarkdownRendererProps {
    /** The markdown source to render (may be a partially streamed answer). */
    markdown: string;
    /** Extra class applied to the output container (defaults to the base one). */
    className?: string;
}
/** Render one markdown source to styled HTML. */
export declare function MarkdownRenderer({ markdown, className }: MarkdownRendererProps): JSX.Element;
//# sourceMappingURL=MarkdownRenderer.d.ts.map