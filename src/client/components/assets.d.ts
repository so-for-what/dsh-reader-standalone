/**
 * Ambient declarations for build assets this package imports as strings (see
 * tsdown.config.ts — the KaTeX stylesheet is turned into an exported JS
 * string at build time, so the `.css` import here is pure type).
 * @module dsh-reader/client/assets
 */

declare module 'katex/dist/katex.min.css' {
  /** The KaTeX stylesheet text, injected as a <style> tag at first use. */
  const css: string
  export default css
}
