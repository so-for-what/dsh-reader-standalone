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
import texmath from 'markdown-it-texmath';
import katex from 'katex';
import { upgradeAsciiMath } from "./ascii-math.js";
// The build turns this CSS file into a plain string module (see
// tsdown.config.ts); KaTeX needs its stylesheet to lay formulas out.
// eslint-disable-next-line import/no-unresolved
import katexCss from 'katex/dist/katex.min.css';
/** The KaTeX stylesheet text; the browser half injects it once, idempotently. */
export const KATEX_CSS = katexCss;
/** The module-level markdown-it instance (built once, reused across surfaces). */
let sharedMd = null;
/** Lazily build the shared renderer with the reader's settings. */
export function getMarkdownIt() {
    if (sharedMd !== null)
        return sharedMd;
    const md = new MarkdownIt({
        html: false,
        linkify: true,
        breaks: true,
        typographer: false,
    });
    // Math through KaTeX — TWO delimiter families, because the model uses both:
    //
    // - `dollars`: `$...$` inline / `$$...$$` display (what the prompt asks for);
    // - `brackets`: `\(...\)` inline / `\[...\]` display (LaTeX's own
    //   convention, which models fall back to constantly — `\[` +
    //   `\begin{bmatrix}` is the usual shape of a multi-line matrix).
    //
    // Before this only `dollars` was configured, so every `\[...\]` formula
    // rendered as literal source: the user saw a wall of `\begin{bmatrix}`, and
    // markdown-it additionally read the bare `=` line inside the block as a
    // **setext heading**, wrapping half the formula in `<h1>`. `mergeDelimiters`
    // accepts an array, so both families coexist in one renderer.
    md.use(texmath, {
        engine: katex,
        delimiters: ['dollars', 'brackets'],
        katexOptions: { throwOnError: false },
    });
    // Open links in a new tab with no opener/referrer leaks. The pointer to the
    // renderer default rule is taken once to stay stable across the `use` calls.
    const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
    md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
        tokens[idx].attrSet('target', '_blank');
        tokens[idx].attrSet('rel', 'noreferrer');
        return defaultLinkOpen(tokens, idx, options, env, self);
    };
    sharedMd = md;
    return md;
}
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
export function normalizeDisplayMath(source) {
    if (!source.includes('\\['))
        return source;
    const lines = source.split('\n');
    const out = [];
    /** Inside a `\[ ... \]` block — the body must be copied verbatim. */
    let inDisplay = false;
    const pushBlank = () => {
        // Collapse to exactly one blank separator; never start the source with one.
        while (out.length > 0 && out[out.length - 1].trim() === '')
            out.pop();
        if (out.length > 0)
            out.push('');
    };
    for (const line of lines) {
        const trimmed = line.trim();
        if (!inDisplay) {
            // An opening delimiter, possibly sharing its line with other text.
            const openAt = trimmed.indexOf('\\[');
            if (openAt < 0) {
                out.push(line);
                continue;
            }
            const before = trimmed.slice(0, openAt).trim();
            const after = trimmed.slice(openAt + 2);
            // Keep any prose that preceded `\[` as its own line, then blank-separate.
            if (before !== '') {
                out.push(before);
            }
            pushBlank();
            const closeAt = after.lastIndexOf('\\]');
            if (closeAt >= 0) {
                // Whole formula on one line: split it into open / body / close lines.
                const body = after.slice(0, closeAt).trim();
                out.push('\\[');
                if (body !== '')
                    out.push(body);
                out.push('\\]');
                const tail = after.slice(closeAt + 2).trim();
                if (tail !== '') {
                    out.push('');
                    out.push(tail);
                }
                continue;
            }
            out.push('\\[');
            const bodyFirst = after.trim();
            if (bodyFirst !== '')
                out.push(bodyFirst);
            inDisplay = true;
            continue;
        }
        // Inside the block: the closing delimiter may share a line with the tail.
        const closeAt = trimmed.lastIndexOf('\\]');
        if (closeAt < 0) {
            out.push(line);
            continue;
        }
        const body = trimmed.slice(0, closeAt).trim();
        if (body !== '')
            out.push(body);
        out.push('\\]');
        inDisplay = false;
        const tail = trimmed.slice(closeAt + 2).trim();
        if (tail !== '') {
            out.push('');
            out.push(tail);
        }
    }
    return out.join('\n');
}
/**
 * Render one markdown source to HTML. ASCII handwritten math (the model's
 * natural "x̂m k,j = ..." convention) is upshifted to `$...$` KaTeX first, then
 * `\[...\]` blocks are blank-line separated, then rendered. Returns escaped
 * `<pre>` text when the renderer itself throws, so a failure can never blank
 * an answer.
 */
export function renderMarkdown(source) {
    try {
        return getMarkdownIt().render(normalizeDisplayMath(upgradeAsciiMath(source ?? '')));
    }
    catch {
        return `<pre>${source ?? ''}</pre>`;
    }
}
