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

// ---------------------------------------------------------------- constants

/** CJK Han characters (not part of formula spans). */
const CJK_RE = /[\u4e00-\u9fff]/

/** CJK punctuation / full-width punctuation (span delimiters). */
const CJK_PUNCT_RE = /[\u3000-\u303f\uff00-\uffef]/

/** Private-use placeholders used while protecting already-valid spans. */
const PH_OPEN = '\ue000'
const PH_CLOSE = '\ue001'

/** Greek lower-case → LaTeX command (only inside a confirmed formula span). */
const GREEK_LOWER: Record<string, string> = {
  α: '\\alpha', β: '\\beta', γ: '\\gamma', δ: '\\delta', ε: '\\varepsilon',
  ζ: '\\zeta', η: '\\eta', θ: '\\theta', ι: '\\iota', κ: '\\kappa',
  λ: '\\lambda', μ: '\\mu', ν: '\\nu', ξ: '\\xi', ο: 'o', π: '\\pi',
  ρ: '\\rho', σ: '\\sigma', τ: '\\tau', υ: '\\upsilon', φ: '\\varphi',
  χ: '\\chi', ψ: '\\psi', ω: '\\omega',
}
/** Greek upper-case → LaTeX command (only inside a confirmed formula span). */
const GREEK_UPPER: Record<string, string> = {
  Γ: '\\Gamma', Δ: '\\Delta', Θ: '\\Theta', Λ: '\\Lambda', Ξ: '\\Xi',
  Π: '\\Pi', Σ: '\\Sigma', Φ: '\\Phi', Ψ: '\\Psi', Ω: '\\Omega',
}

/** superscript unicode digits/letters → `^{...}` (only inside a formula). */
const SUPERSCRIPT_MAP: Record<string, string> = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6',
  '⁷': '7', '⁸': '8', '⁹': '9', '⁺': '+', '⁻': '-', '⁼': '=', 'ⁿ': 'n',
}
/** subscript unicode digits/letters → `_{...}` (only inside a formula). */
const SUBSCRIPT_MAP: Record<string, string> = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6',
  '₇': '7', '₈': '8', '₉': '9', '₊': '+', '₋': '-', '₌': '=', 'ₙ': 'n',
}

/** Math sign replacements (only inside a confirmed formula span). */
const SYMBOL_MAP: Record<string, string> = {
  '−': '-', '×': '\\times', '·': '\\cdot', '÷': '\\div', '±': '\\pm',
  '≈': '\\approx', '≠': '\\ne', '≤': '\\le', '≥': '\\ge', '∈': '\\in',
  '→': '\\rightarrow', '←': '\\leftarrow', '∑': '\\sum', '∫': '\\int',
  '∞': '\\infty', '∂': '\\partial', '∇': '\\nabla', '√': '\\sqrt{}',
}

// ------------------------------------------------------------------ signals

/** Strong math smell signals. A span must match at least one to be converted. */
const STRONG_SIGNAL = new RegExp(
  [
    /[\u0370-\u03ff]/,                                     // greek letters
    /[\u02c6\u02dc\u00af]/,                                // ˆ ~ ¯ accents
    /[\u2070-\u209f]/,                                     // unicode super/subscripts
    /\^[0-9{]|\_[0-9{]/,                                   // ^ or _ followed by digit/{ (kept narrow to avoid "foo_bar")
    /[\u2212\u00d7\u00b7\u00f7\u00b1\u221a\u2211\u222b\u2208\u2209\u2260\u2264\u2265\u2192\u2190]/, // math signs
    /[A-Za-z\u0370-\u03ff][0-9a-z]\s+[0-9A-Za-z]{1,2}\s*,\s*[0-9A-Za-z]{1,2}/, // "xm k,j" index-comma form
  ].map((re) => re.source).join('|'),
)

/** A span that was polluted by a placeholder is never treated as math. */
function hasPlaceholder(text: string): boolean {
  return text.includes(PH_OPEN) || text.includes(PH_CLOSE)
}

/** Whether one CJK-free run looks like an ASCII handwritten formula. */
function looksLikeMath(run: string): boolean {
  if (run.length === 0 || hasPlaceholder(run)) return false
  return STRONG_SIGNAL.test(run)
}

// -------------------------------------------------------------- conversion

/** Convert one confirmed formula run to KaTeX-legal LaTeX (no `$` wrapper). */
function toLatex(run: string): string {
  let out = run

  // 1. "xm k,j" space-separated index/upscript form → `x_m^{k,j}`. Requires a
  //    comma-group upscript (the "k,j" style) so "he said" / "in 5" never hits.
  out = out.replace(
    /([A-Za-z\u0370-\u03ff])([0-9a-z])\s+([0-9A-Za-z]{1,2}(?:\s*,\s*[0-9A-Za-z]{1,2})*)/g,
    (match, base, sub, sup) => {
      const clean = sup.replace(/\s+/g, '')
      if (clean.length <= 8 && countCommas(clean) >= 1) {
        return `${base}_{${sub}}^{${clean}}`
      }
      return match
    },
  )

  // 2. ASCII underscore / caret index-exponent: `x_1`→`x_{1}`, `a^2`→`a^{2}`.
  //    Order matters: underscore first so `x_m^k` becomes `x_{m}^k` then `x_{m}^{k}`.
  out = out.replace(/([A-Za-z0-9}\u0370-\u03ff])\_([0-9A-Za-z]+)/g, '$1_{$2}')
  out = out.replace(/([A-Za-z0-9}\u0370-\u03ff])\^([0-9A-Za-z]+)/g, '$1^{$2}')

  // 3. Accent prefix: "ˆx"→`\hat{x}`, "˜x"→`\tilde{x}`, "¯x"→`\bar{x}`.
  //    Done after the index form so "ˆxm k,j" → `\hat{x}_m^{k,j}`.
  out = out.replace(/\u02c6([A-Za-z\u0370-\u03ff])/g, '\\hat{$1}')
  out = out.replace(/\u02dc([A-Za-z\u0370-\u03ff])/g, '\\tilde{$1}')
  out = out.replace(/\u00af([A-Za-z\u0370-\u03ff])/g, '\\bar{$1}')

  // 4. Greek letters → LaTeX command names.
  out = out.replace(/[\u0370-\u03ff]/g, (ch) => GREEK_LOWER[ch] ?? ch)
  out = out.replace(/[\u0391-\u03a1\u03a3-\u03a9]/g, (ch) => GREEK_UPPER[ch] ?? ch)

  // 5. Unicode super/subscript digits → explicit ^{}/_{} (skip "√ " placeholders).
  out = out.replace(/[\u2070-\u209f]/g, (ch) => SUPERSCRIPT_MAP[ch] ? `^{${SUPERSCRIPT_MAP[ch]}}` : ch)
  out = out.replace(/[\u2080-\u209c]/g, (ch) => SUBSCRIPT_MAP[ch] ? `_{${SUBSCRIPT_MAP[ch]}}` : ch)

  // 6. Math signs → LaTeX. Radical needs argument-free form kept as `\sqrt{}`.
  out = out.replace(/\u221a(?=\s*[A-Za-z0-9\u0370-\u03ff({])/g, '\\sqrt')
  out = out.replace(/[\u2212\u00d7\u00b7\u00f7\u00b1\u2248\u2260\u2264\u2265\u2208\u2192\u2190\u2211\u222b\u221e\u2202\u2207]/g, (ch) => SYMBOL_MAP[ch] ?? ch)

  return out
}

/** Count commas — used to vet index-comma upscripts ("k,j" vs "said"). */
function countCommas(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i += 1) if (text[i] === ',') n += 1
  return n
}

/** `{}` must balance before wrapping in `$...$`; otherwise keep the original. */
function bracesBalanced(text: string): boolean {
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') depth += 1
    else if (ch === '}') depth -= 1
    if (depth < 0) return false
  }
  return depth === 0
}

// ── bare LaTeX (the model writes `\pi_{0.5}`, `StarVLA-\alpha` without `$`) ─

/**
 * Whitelist of LaTeX control words we will upshift to `$...$` when they appear
 * bare (no `$` wrapper) in a CJK-free run. Deliberately narrow: it covers the
 * greek letters / common math the model emits inside tables and inline prose
 * ("StarVLA-\alpha"), while NOT covering control sequences that appear in
 * ordinary text (`\n`, `\t`, `\d`, `\s`, paths, regexes, escapes).
 */
const LATEX_CMDS = new Set([
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta',
  'theta', 'vartheta', 'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'pi',
  'rho', 'sigma', 'varsigma', 'tau', 'upsilon', 'phi', 'varphi', 'chi', 'psi',
  'omega', 'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Upsilon',
  'Phi', 'Psi', 'Omega',
  'times', 'cdot', 'div', 'pm', 'mp', 'neq', 'ne', 'leq', 'geq', 'll', 'gg',
  'approx', 'sim', 'equiv', 'in', 'notin', 'subset', 'supset', 'cup', 'cap',
  'land', 'lor', 'neg', 'forall', 'exists', 'to', 'rightarrow', 'leftarrow',
  'leftrightarrow', 'infty', 'partial', 'nabla', 'sum', 'prod', 'int', 'oint',
  'sqrt', 'frac', 'dfrac', 'tfrac', 'text', 'mathrm',
  'mathbf', 'mathbb', 'mathcal', 'mathit', 'operatorname', 'hat', 'tilde',
  'bar', 'vec', 'dot', 'ddot', 'overline', 'underline', 'log', 'ln', 'sin',
  'cos', 'tan', 'exp', 'max', 'min', 'argmax', 'argmin',
])

/** One structural tail after `\cmd`: `{...}` / `^{...}` / `_{...}` / `^x` /
 *  `_x` / a plain number / a nested command. CJK is never swallowed. The
 *  whole alternation is `^`-anchored so _exec_ must match at the head of the
 *  remaining slice — otherwise the regex engine skips whitespace and grabs a
 *  spaced-out table digit ("\\alpha  88.0" would swallow the data column).
 *  The bare number alternative carries no leading `\s*`: digits are only part
 *  of the token when glued to it (`\pi0.5`), not when separated by space. */
const BARE_TAIL = new RegExp(
  '^(?:'
  + [
    /(\s*\{[^{}\n\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]{0,60}\})/.source,
    /(\s*\^\{[^{}\n\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]{0,30}\})/.source,
    /(\s*_\{[^{}\n\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]{0,30}\})/.source,
    /(\s*[\^_][0-9A-Za-z])/.source,
    /([0-9]+(?:\.[0-9]{1,4})?)/.source,
    /(\s*\\[A-Za-z]+(?:\s*\{[^{}\n\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]{0,60}\})?)/.source,
  ].join('|')
  + ')',
)

/** How far a bare-LaTeX fragment extends past its control word. */
function scanLatexToken(src: string, from: number): number {
  let i = from
  for (let n = 0; n < 10; n += 1) {
    const m = BARE_TAIL.exec(src.slice(i))
    if (m === null || m[0].length === 0) break
    i += m[0].length
  }
  return i
}

/** Whether a CJK-free run contains a whitelisted bare LaTeX control word. */
function hasBareLatex(run: string): boolean {
  const re = /\\([A-Za-z]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(run)) !== null) {
    if (LATEX_CMDS.has(m[1])) return true
  }
  return false
}

/**
 * Wrap whitelisted bare-LaTeX fragments (`\pi_{0.5}`, `StarVLA-\alpha`) in
 * `$...$`. Only whole tokens (control word + its structural tail) are wrapped,
 * so surrounding English prose is left alone and a token is never split.
 */
function upshiftBareLatex(run: string): string {
  if (hasPlaceholder(run)) return run
  let out = ''
  let last = 0
  const re = /\\([A-Za-z]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(run)) !== null) {
    if (!LATEX_CMDS.has(m[1])) continue
    const end = scanLatexToken(run, re.lastIndex)
    const token = run.slice(m.index, end)
    if (token.length > 80 || !bracesBalanced(token)) continue
    out += run.slice(last, m.index) + `$${token}$`
    last = end
    re.lastIndex = end
  }
  out += run.slice(last)
  return out
}

// ------------------------------------------------------------------- driver

/** Upgrade one converted run into an inline (`$...$`) or display (`$$...$$`)
 *  block depending on whether it stands alone on its line. */
function wrapFormula(latex: string, prevChar: string, nextChar: string): string {
  const lineAlone = (prevChar === '' || prevChar === '\n' || prevChar === ' ') &&
    (nextChar === '' || nextChar === '\n' || nextChar === ' ')
  return lineAlone ? `$$${latex}$$` : `$${latex}$`
}

/** Fast-path check: does this source contain any candidate math marker at
 *  all? Used to avoid scanning already-clean streaming deltas. A bare LaTeX
 *  control word (`\pi`, `\alpha`) or an orphan `$$` must ALSO unlock the
 *  pipeline — otherwise a pure-ASCII "$$π0.5" or "StarVLA-\alpha" slab is
 *  short-circuited before the dangerous `$$` / bare-LaTeX handling runs. */
const ANY_MARKER = /[\u0370-\u03ff\u02c6\u02dc\u00af\u2070-\u209f\u2212\u00d7\u00b7\u00f7\u00b1\u221a\u2211\u222b\u2208\u2209\u2260\u2264\u2265\u2192\u2190^_]|\\([A-Za-z]+)|\${2}/

/**
 * Convert ASCII handwritten-math spans inside a markdown source into
 * KaTeX-rendered math. Already-valid math / code / links are left untouched;
 * natural-language prose is never modified.
 */
export function upgradeAsciiMath(source: string): string {
  if (!ANY_MARKER.test(source)) return source

  // 1. Protect already-valid spans with private-range placeholders.
  const protectedSpans: string[] = []
  const protect = (text: string): string => {
    protectedSpans.push(text)
    return `${PH_OPEN}${(protectedSpans.length - 1).toString(36)}${PH_CLOSE}`
  }
  let text = source.replace(/```[\s\S]*?```/g, protect)                    // fenced code
  text = text.replace(/`[^`\n]*`/g, protect)                               // inline code
  // LaTeX-bracket math must be protected BEFORE anything else touches it: the
  // ASCII upshift below only knows `$...$`, so it used to re-wrap the LaTeX
  // inside `\[ ... \]` into `$...$` — `\theta` became `$\theta$` inside an
  // already-math block, and KaTeX then choked on the nested dollars
  // ("Can't use function '$' in math mode"). Both forms are protected here.
  text = text.replace(/\\\[[\s\S]*?\\\]/g, protect)                        // \[ display \]
  text = text.replace(/\\\([\s\S]*?\\\)/g, protect)                        // \( inline \)
  // Display math is only protected when it stands on its own line; a `$$`
  // inside a table cell or an unclosed `$$` must never pair across lines (that
  // used to swallow the whole following table rows into one garbled equation).
  text = text.replace(/^\s*\$\$[\s\S]*?\$\$\s*$/gm, protect)              // display math (own line)
  // Drop every remaining `$$` (row-inline / unclosed). The bare-LaTeX pass
  // below then re-wraps whatever real formula it introduced, so "$$π0.5"
  // becomes "π0.5" → `$\pi0.5$` instead of a broken `$$` slab.
  text = text.replace(/\${2}/g, '')
  text = text.replace(/\$[^\n$]*?\$/g, protect)                            // inline math
  text = text.replace(/\[[^\]]*\]\([^)]*\)/g, protect)                     // links

  // 2. Walk CJK-free runs (formula candidates) and upshift strong-math ones.
  let result = ''
  let cursor = 0
  const runRe = /[^\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\u0000-\u001f\ue000\ue001]+/g
  let match: RegExpExecArray | null
  while ((match = runRe.exec(text)) !== null) {
    const run = match[0]
    const start = match.index
    const end = start + run.length
    result += text.slice(cursor, start)
    // Bare LaTeX first: `\pi_{0.5}` / `StarVLA-\alpha` are already LaTeX and
    // must be wrapped whole, not mangled by the ASCII upshift (which would
    // rewrite `_{0.5}` into `_{0}.5`).
    if (hasBareLatex(run)) {
      const bare = upshiftBareLatex(run)
      if (bare !== run) {
        result += bare
        cursor = end
        continue
      }
    }
    if (looksLikeMath(run)) {
      const latex = toLatex(run)
      if (latex !== run && bracesBalanced(latex)) {
        const prev = start > 0 ? text[start - 1] : ''
        const next = end < text.length ? text[end] : ''
        result += wrapFormula(latex, prev, next)
        cursor = end
        continue
      }
    }
    result += run
    cursor = end
  }
  result += text.slice(cursor)

  // 3. Restore protected spans. The replacement MUST be a function — a string
  //    replacement would re-interpret `$$` inside the math source as a single
  //    `$` (String.replace special pattern), corrupting display math.
  let restore = result
  for (let i = 0; i < protectedSpans.length; i += 1) {
    restore = restore.replace(
      new RegExp(`${PH_OPEN}${i.toString(36)}${PH_CLOSE}`, 'g'),
      () => protectedSpans[i],
    )
  }
  return restore
}
