/**
 * ASCII-math upshift tests: converts the reader's model-emitted ASCII
 * handwritten formulas ("ˆxm k,j", "σm k,j", "dˆx/dσ = ε − x") into KaTeX
 * renderable `$...$`, while leaving natural-language prose, code, links and
 * already-valid math completely untouched. These pin the conservative span
 * detection and the per-span conversion of renderMarkdown.
 * @module dsh-reader/tests/ascii-math
 */

import { describe, expect, it } from 'vitest'
import { renderMarkdown } from '../src/client/markdown-core.ts'
import { upgradeAsciiMath } from '../src/client/ascii-math.ts'

describe('upgradeAsciiMath', () => {
  it('converts the noisy-sample formula (user example 1)', () => {
    const src = 'ˆxm k,j = (1 − σm k,j) xm k,j + σm k,j εm k,j'
    const out = upgradeAsciiMath(src)
    expect(out).toContain('$')
    expect(out).toContain('\\hat{x}_{m}^{k,j}')
    expect(out).toContain('\\sigma_{m}^{k,j}')
    expect(out).toContain('x_{m}^{k,j}')
    expect(out).toContain('\\varepsilon_{m}^{k,j}')
    expect(out).not.toContain('（') // no stray CJK
  })

  it('converts the velocity-field formula and /dσ (user example 2)', () => {
    const src = 'um k,j = εm k,j − xm k,j：因为dˆx/dσ = ε − x。'
    const out = upgradeAsciiMath(src)
    expect(out).toContain('u_{m}^{k,j} = \\varepsilon_{m}^{k,j} - x_{m}^{k,j}')
    expect(out).toContain('$d\\hat{x}/d\\sigma = \\varepsilon - x$')
  })

  it('renders the converted formula as real KaTeX through renderMarkdown', () => {
    const html = renderMarkdown('ˆxm k,j = (1 − σm k,j) xm k,j + σm k,j εm k,j')
    expect(html).toContain('class="katex"')
    expect(html).toContain('katex')
  })

  it('renders the velocity-field formula with a hat through renderMarkdown', () => {
    const html = renderMarkdown('um k,j = εm k,j − xm k,j：因为dˆx/dσ = ε − x。')
    expect(html).toContain('class="katex"')
  })

  it('keeps already-valid `$...$` math untouched (no double wrap)', () => {
    const src = '本式 $E = mc^2$ 是质能方程。'
    const out = upgradeAsciiMath(src)
    expect(out).toBe(src)
  })

  it('keeps display math / code / links untouched', () => {
    const src = '$$\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$\n\n```python\nx_m = 1\n```\n\n[link](https://example.com/x_m)'
    const out = upgradeAsciiMath(src)
    expect(out).toBe(src)
  })

  it('leaves natural Chinese prose with numbers untouched', () => {
    const src = '这里有 3 个三角形，面积为 5。'
    expect(upgradeAsciiMath(src)).toBe(src)
  })

  it('leaves plain English prose untouched', () => {
    const src = 'The model is trained on a large dataset with m = 3 workers.'
    expect(upgradeAsciiMath(src)).toBe(src)
  })

  it('does not treat an ordinary comma list as math', () => {
    const src = 'options: k, j, m'
    expect(upgradeAsciiMath(src)).toBe(src)
  })

  it('leaves plain symbols without math context alone (e.g. "3，4" stays text)', () => {
    expect(upgradeAsciiMath('价格是 3，4 元')).toBe('价格是 3，4 元')
  })

  it('handles the full realistic AI answer with inline Chinese explanation', () => {
    const src = 'ˆxm k,j = (1 − σm k,j) xm k,j + σm k,j εm k,j：这是带噪样本，是干净目标与噪声的线性组合。'
    const out = upgradeAsciiMath(src)
    expect(out).toContain('$\\hat{x}_{m}^{k,j} = (1 - \\sigma_{m}^{k,j}) x_{m}^{k,j} + \\sigma_{m}^{k,j} \\varepsilon_{m}^{k,j}$')
    expect(out).toContain('这是带噪样本')
  })

  it('renders the user-realistic answer to KaTeX html', () => {
    const src = 'ˆxm k,j = (1 − σm k,j) xm k,j + σm k,j εm k,j：这是带噪样本，是干净目标与噪声的线性组合。'
    const html = renderMarkdown(src)
    expect(html).toContain('class="katex"')
    // KaTeX must have parsed every intended symbol (not emitted raw ASCII).
    expect(html).not.toContain('ˆxm')
  })

  it('keeps a URL with braces/tokens untouched', () => {
    const src = '见 https://example.com/a_b?x=1'
    expect(upgradeAsciiMath(src)).toBe(src)
  })

  it('keeps a whole-word index like "value: x_1" untouched unless clear math', () => {
    // "x_1" is genuinely math-like, so it IS converted — but prose quoting it
    // must still be safe. Verify the conversion is scoped, not destructive.
    const out = upgradeAsciiMath('设为 x_1，后取平均')
    expect(out).toContain('x_{1}')
    expect(out).toContain('后取平均')
  })
})

describe('bare LaTeX upshift (model writes \\pi_{0.5} without $)', () => {
  it('wraps a whole bare LaTeX token (do not mangle `_{0.5}`)', () => {
    expect(upgradeAsciiMath('方法 \\pi_{0.5} 成功率 92.3%')).toContain('$\\pi_{0.5}$')
  })

  it('wraps a trailing greek suffix without touching surrounding prose', () => {
    expect(upgradeAsciiMath('StarVLA-\\alpha 与 N0-TWAM')).toBe('StarVLA-$\\alpha$ 与 N0-TWAM')
  })

  it('renders a bare-LaTeX table row through KaTeX instead of source', () => {
    const src = 'UniVTAC 仿真基准（8 任务平均成功率）\n| 方法 | 平均成功率 |\n| --- | --- |\n| \\pi_{0.5} | 92.3% |\n| StarVLA-\\alpha | 88.0% |'
    const html = renderMarkdown(src)
    expect(html).toContain('class="katex"') // math actually rendered
    // The source must not surface as plain cell text (KaTeX's <annotation>
    // embeds the tex string for accessibility, which is fine — only a td with
    // the raw source as its text content is a regression).
    expect(html).not.toMatch(/<td>[^<]*\\pi/)
    expect(html).not.toMatch(/<td>[^<]*alpha/)
  })

  it('handles a compound token like \\frac and nested commands', () => {
    expect(upgradeAsciiMath('损失 \\frac{1}{2}\\|x\\|^2')).toContain('$\\frac{1}{2}')
    // `\|` (norm bars) are not whitelisted and `\left/\right` are deliberately
    // excluded — they are left untouched rather than producing broken halves.
    expect(upgradeAsciiMath('\\left[0,1\\right] 范围')).toBe('\\left[0,1\\right] 范围')
  })

  it('does not treat control words from ordinary text as latex', () => {
    // `\n` / `\d` / backslash escapes are not math commands.
    expect(upgradeAsciiMath('格式 \\n 换行，正则 \\d 匹配')).toBe('格式 \\n 换行，正则 \\d 匹配')
    expect(upgradeAsciiMath('C:\\tmp\\report')).toBe('C:\\tmp\\report')
  })

  it('does not double-wrap a token that is already inside inline math', () => {
    const src = '公式 $\\alpha = 1$ 与 $StarVLA-\\alpha$'
    expect(upgradeAsciiMath(src)).toBe(src)
  })
})

describe('orphan / row-inline `$$` normalization', () => {
  it('drops an unclosed `$$` and still upshifts the formula next to it', () => {
    const out = upgradeAsciiMath('方法\t平均成功率\n$$\\pi0.5\t92.3%\nStarVLA-$$\\alpha\t88.0%')
    expect(out).not.toContain('$$')
    expect(out).toContain('$\\pi0.5$')
    expect(out).toContain('StarVLA-$\\alpha$')
  })

  it('renders the former garbled rows to separate KaTeX cells, not one blob', () => {
    const src = '方法\t平均成功率\n$$\\pi0.5\t92.3%\nStarVLA-$$\\alpha\t88.0%'
    const html = renderMarkdown(src)
    expect(html).not.toContain('92.3StarVLA') // no cross-row merged equation
    expect(html).toContain('class="katex"')
  })

  it('keeps a real own-line display math block intact', () => {
    const src = '$$\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$'
    expect(upgradeAsciiMath(src)).toBe(src)
  })

  it('turns a row-inline `$$...$$` into a proper inline formula', () => {
    const src = '| $$\\pi_{0.5}$$ | 92.3% |'
    const out = upgradeAsciiMath(src)
    expect(out).toContain('$\\pi_{0.5}$')
    expect(out).not.toContain('$$')
  })
})
