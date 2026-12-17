/**
 * Markdown rendering core tests: GFM tables, KaTeX inline / display math,
 * fenced code, raw-HTML escaping (`html:false`), link hardening (new tab +
 * no opener) and the reject of `javascript:` URLs. These pin the shared
 * renderer used by the .md viewer and the AI sidebar's streamed answers.
 *
 * Note: the KaTeX stylesheet text exists only in the built browser bundle
 * (the tsdown config turns it into a string module), so it is verified on the
 * build artifact, not here.
 * @module dsh-reader/tests/markdown-renderer
 */

import { describe, expect, it } from 'vitest'
import { normalizeDisplayMath, renderMarkdown } from '../src/client/markdown-core.ts'

describe('markdown-core', () => {
  it('renders a GFM table with headers', () => {
    const html = renderMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |\n')
    expect(html).toContain('<table>')
    expect(html).toContain('<th>a</th>')
    expect(html).toContain('<td>2</td>')
  })

  it('renders inline `$...$` math as KaTeX', () => {
    const html = renderMarkdown('本式 $E = mc^2$ 是质能方程。')
    expect(html).toContain('class="katex"')
    expect(html).toContain('E')
  })

  it('renders a display `$$...$$` block as a KaTeX display', () => {
    const html = renderMarkdown('$$\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$')
    expect(html).toContain('katex-display')
    expect(html).toMatch(/\\frac\{\\sqrt\{\\pi\}\}\{2\}/)
  })

  it('escapes raw HTML and never emits script tags', () => {
    const html = renderMarkdown('<script>alert(1)</script>\n\n**ok**')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('<strong>ok</strong>')
  })

  it('outside-escaped fences render a code block', () => {
    const html = renderMarkdown('```python\nprint("hi")\n```')
    expect(html).toContain('<pre><code class="language-python">')
  })

  it('rejects javascript: links and opens valid links in a new tab', () => {
    const safe = renderMarkdown('[link](https://example.com/a)')
    expect(safe).toContain('target="_blank"')
    expect(safe).toContain('rel="noreferrer"')
    // markdown-it refuses to build an <a> for javascript: URLs — the source
    // stays as plain text, so no executable href can ever enter the DOM.
    const evil = renderMarkdown('[bad](javascript:alert(1))')
    expect(evil).not.toContain('<a')
    expect(evil).not.toContain('href=')
  })

  it('renders headings and lists', () => {
    const html = renderMarkdown('## 标题\n\n- 一\n- 二\n')
    expect(html).toContain('<h2>标题</h2>')
    expect(html).toContain('<li>一</li>')
  })
})

/**
 * `\[ ... \]` and `\( ... \)` (2026-10-26 user report: "md 的渲染非常糟糕").
 *
 * The renderer used to configure only texmath's `dollars` family, so every
 * LaTeX-bracket formula the model wrote came out as literal source — the user
 * saw a wall of `\begin{bmatrix}` — and markdown-it read the bare `=` line in
 * the middle of the matrix as a **setext heading**, wrapping half the formula in
 * `<h1>`. Both families are now configured, and `\[ ... \]` blocks get the
 * blank lines markdown-it's block rule requires.
 */
describe('LaTeX bracket delimiters', () => {
  it('renders inline \\( ... \\) as KaTeX', () => {
    const html = renderMarkdown('网络输入是 \\(v_t(x;\\theta)\\)，输出同维向量。')
    expect(html).toContain('class="katex"')
    // The delimiters themselves must be consumed, not shown.
    expect(html).not.toContain('\\(')
    expect(html).not.toContain('\\)')
  })

  it('renders a \\[...\\] display block, including a multi-line bmatrix', () => {
    const html = renderMarkdown([
      '构造增广反向 ODE：',
      '\\[',
      '\\frac{d}{ds}',
      '\\begin{bmatrix}',
      '\\phi_{1-s}(x)\\\\',
      'f(1-s)',
      '\\end{bmatrix}',
      '=',
      '\\begin{bmatrix}',
      '-v_{1-s}(\\phi_{1-s}(x))\\\\',
      '\\operatorname{div}\\bigl(v_{1-s}(\\phi_{1-s}(x))\\bigr)',
      '\\end{bmatrix},',
      '\\]',
      '初值',
    ].join('\n'))
    expect(html).toContain('katex-display')
    // The bare `=` between the two matrices is a setext-heading trigger; it
    // must stay inside the formula instead of becoming an <h1>.
    expect(html).not.toContain('<h1')
    // Prose after the block survives as its own paragraph.
    expect(html).toContain('初值')
  })

  it('keeps `$...$` working alongside the bracket family', () => {
    const html = renderMarkdown('两个写法：$x_1$ 与 \\(x_2\\)。')
    const katexCount = (html.match(/class="katex"/g) ?? []).length
    expect(katexCount).toBe(2)
  })

  it('separates a \\[ that shares its line with prose', () => {
    // Models often write the delimiter right after a colon with no blank line.
    const html = renderMarkdown('结论如下：\\[\nx + y\n\\]\n其中 x 是变量')
    expect(html).toContain('katex-display')
    expect(html).toContain('<p>结论如下：</p>')
    // The trailing prose must not be swallowed into the formula.
    expect(html).toMatch(/<\/eqn><\/section>[\s\S]*其中 x 是变量/)
  })

  it('handles a single-line \\[ x \\] formula', () => {
    const html = renderMarkdown('文本\n\\[ x_1 + y \\]\n结束')
    expect(html).toContain('katex-display')
    expect(html).toContain('结束')
  })
})

describe('normalizeDisplayMath', () => {
  it('returns the source untouched when there is no \\[ delimiter', () => {
    const src = '普通文本 $x_1$ 与 **粗体** 不变'
    expect(normalizeDisplayMath(src)).toBe(src)
  })

  it('inserts exactly one blank line before the opening delimiter', () => {
    expect(normalizeDisplayMath('文本\n\\[\nx\n\\]')).toBe('文本\n\n\\[\nx\n\\]')
  })

  it('is idempotent', () => {
    const once = normalizeDisplayMath('文本\n\\[\nx\n\\]\n结束')
    expect(normalizeDisplayMath(once)).toBe(once)
  })

  it('splits a single-line display formula into three lines', () => {
    // The block rule needs `\[` / `\]` on their own lines, so a one-line
    // formula is expanded. No blank line is inserted after `\]`: the block
    // rule consumes its own terminator, and the following prose still lands in
    // its own paragraph (verified through the renderer, not just the string).
    expect(normalizeDisplayMath('前\n\\[ a+b \\]\n后')).toBe('前\n\n\\[\na+b\n\\]\n后')
  })

  it('never reflows the formula body (a `\\\\` row break must survive)', () => {
    const out = normalizeDisplayMath('\\[\n\\begin{bmatrix}\na\\\\\nb\n\\end{bmatrix}\n\\]')
    expect(out).toContain('a\\\\\nb')
  })
})
