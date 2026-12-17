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

import { useMemo } from 'react'
import { KATEX_CSS, renderMarkdown } from '../markdown-core.ts'
import css from '../styles/reader.module.css'

/** Inject the KaTeX stylesheet once (idempotent, DOM-guarded for SSR). */
let katexCssInjected = false
function ensureKatexCss(): void {
  if (katexCssInjected || typeof document === 'undefined') return
  katexCssInjected = true
  if (document.getElementById('dsh-reader-katex-css') !== null) return
  const style = document.createElement('style')
  style.id = 'dsh-reader-katex-css'
  style.textContent = KATEX_CSS
  document.head.appendChild(style)
}

export interface MarkdownRendererProps {
  /** The markdown source to render (may be a partially streamed answer). */
  markdown: string
  /** Extra class applied to the output container (defaults to the base one). */
  className?: string
}

/** Render one markdown source to styled HTML. */
export function MarkdownRenderer({ markdown, className }: MarkdownRendererProps): JSX.Element {
  const html = useMemo(() => {
    ensureKatexCss()
    return renderMarkdown(markdown ?? '')
  }, [markdown])
  return <div className={className ?? css.mdRenderBody} dangerouslySetInnerHTML={{ __html: html }} />
}
