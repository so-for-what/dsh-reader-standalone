/**
 * ascii-math: a conservative upshift that turns the ASCII handwritten-math
 * conventions models often emit ("x̂" / "xm k,j" / "σ = ε − x" / "a^2") into
 * KaTeX-legal LaTeX wrapped in `$...$`, so the reader can render them instead
 * of showing raw ASCII. It only touches spans that *look* like math (greek
 * letters, hats, exponent/index markers, math symbols, index-comma upscripts)
 * and leaves natural-language prose completely alone — a span that fails the
 * smell test is returned byte-for-byte unchanged.
 *
 * Safety model:
 * - Math blocks (`$$...$$`), inline math (`$...$`), fenced code, inline code
 *   and links are protected first (swapped for private-range placeholders and
 *   restored after), so a span that is already legal math is never re-wrapped.
 * - Only runs of text that contain no CJK char / CJK punctuation (in practice
 *   the model's formulas sit in Chinese explanations, delimited by CJK text)
 *   and match a strong math signal are converted; everything else is untouched.
 * - A formula whose braces are unbalanced after conversion is abandoned (the
 *   original span is kept) so we can never hand KaTeX a broken expression.
 *
 * @module dsh-reader/client/ascii-math
 */
/**
 * Convert ASCII handwritten-math spans inside a markdown source into
 * KaTeX-rendered math. Already-valid math / code / links are left untouched;
 * natural-language prose is never modified.
 */
export declare function upgradeAsciiMath(source: string): string;
//# sourceMappingURL=ascii-math.d.ts.map