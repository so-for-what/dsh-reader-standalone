/**
 * Ambient module declarations for `markdown-it-texmath`, which ships no types.
 * Minimal typings for the options object this plugin passes; the module value
 * is a `(md, options?) => void` plugin-mount function (CJS default export).
 * @module markdown-it-texmath
 */

declare module 'markdown-it-texmath' {
  import type MarkdownIt from 'markdown-it'
  import type katex from 'katex'

  /** Options accepted by the texmath markdown-it plugin. */
  export interface TexMathOptions {
    /** The math engine used to render formulas (KaTeX here). */
    engine?: typeof katex
    /** Delimiter preset, e.g. 'dollars' for `$...$` / `$$...$$`. */
    delimiters?: string | string[]
    /** Options forwarded to the KaTeX renderer. */
    katexOptions?: Record<string, unknown>
    /** Extra LaTeX macros for KaTeX. */
    macros?: Record<string, string>
    /** Require surrounding whitespace for inline `$...$` math. */
    outerSpace?: boolean
  }

  /** Mount the math rules onto a markdown-it instance. */
  const texmath: (md: MarkdownIt, options?: TexMathOptions) => void
  export default texmath
}
