/**
 * markdown-core: the DOM-free rendering core shared by the reader's markdown
 * surfaces (the .md viewer and the AI sidebar's rendered answers) and by
 * tests. markdown-it + markdown-it-texmath + KaTeX render GFM tables, fenced
 * code, lists, quotes, links, images and math (`$...$` inline / `$$...$$` and
 * ```math displays). The KaTeX stylesheet is exported here as a string so the
 * React shell can inject it once — this module itself never touches the DOM.
 *
 * Safety: `html:false` escapes raw HTML the model may emit, the default link
 * validator rejects `javascript:` URLs, and every link opens in a new tab with
 * `rel=noreferrer`.
 * @module dsh-reader/client/markdown-core
 */
import MarkdownIt from 'markdown-it';
/** The KaTeX stylesheet text; the browser half injects it once, idempotently. */
export declare const KATEX_CSS: string;
/** Lazily build the shared renderer with the reader's settings. */
export declare function getMarkdownIt(): InstanceType<typeof MarkdownIt>;
/**
 * Give `\[ ... \]` display math the blank lines markdown-it's block rules need.
 *
 * Why this is required: texmath's `brackets` block rule hooks in *before*
 * `fence` and only matches when `\[` starts a line — and markdown-it only
 * treats that line as a fresh block when the previous line is blank. A model
 * writing
 *
 *     构造增广反向 ODE：
 *     \[
 *     ...
 *     \]
 *
 * (no blank line after the colon) therefore gets no math block at all; with
 * `breaks:true` the whole formula becomes one paragraph of literal source.
 * The same happens in reverse at the closing delimiter.
 *
 * Only the delimiter lines are separated, never the formula's interior: the
 * body of a `\[ ... \]` may contain blank-looking sequences that are load
 * bearing (a `\\` line break inside `bmatrix`), and texmath re-reads the
 * content verbatim.
 *
 * Single-line `\[ x + y \]` is normalised to the multi-line shape here too,
 * because the block rule requires the closing delimiter on its own line.
 */
export declare function normalizeDisplayMath(source: string): string;
/**
 * Render one markdown source to HTML. ASCII handwritten math (the model's
 * natural "x̂m k,j = ..." convention) is upshifted to `$...$` KaTeX first, then
 * `\[...\]` blocks are blank-line separated, then rendered. Returns escaped
 * `<pre>` text when the renderer itself throws, so a failure can never blank
 * an answer.
 */
export declare function renderMarkdown(source: string): string;
//# sourceMappingURL=markdown-core.d.ts.map