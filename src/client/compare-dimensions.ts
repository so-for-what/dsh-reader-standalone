/**
 * Compare view pure helpers: the compare set is a small list of PDF rel paths
 * (2..4) the user picked to read side by side; the dimension table holds one
 * free-text cell per paper per dimension. Two dimension sets mirror the AI
 * template sets: the research-paper set (方法 / 实验 / 贡献 / 局限) and the
 * survey set (覆盖范围 / 分类体系 / 谱系比较 / 开放问题 — survey_* template
 * keys the AI fill reuses). Everything here is a pure function so the compare
 * UI logic is unit-testable without a DOM.
 * @module dsh-reader/client/compare-dimensions
 */

import type { ReaderTemplateKey, ReaderTemplateSet } from '../core/types.ts'

/** The four research-paper comparison dimensions (display order). */
export const COMPARE_DIMENSIONS: readonly ReaderTemplateKey[] = [
  'method',
  'experiment',
  'contribution',
  'limitation',
]

/** The four survey / review comparison dimensions (display order). */
export const COMPARE_SURVEY_DIMENSIONS: readonly ReaderTemplateKey[] = [
  'survey_scope',
  'survey_taxonomy',
  'survey_comparison',
  'survey_challenges',
]

/** The dimension list for one template set. */
export function compareDimensionsFor(set: ReaderTemplateSet): readonly ReaderTemplateKey[] {
  return set === 'survey' ? COMPARE_SURVEY_DIMENSIONS : COMPARE_DIMENSIONS
}

/** Cap on how many papers can be compared at once. */
export const COMPARE_MAX = 4

/** Minimum papers to make a meaningful comparison. */
export const COMPARE_MIN = 2

/** One paper in the compare set. */
export interface ComparePaper {
  /** Library rel path of the PDF. */
  rel: string
  /** Display title (basename without extension). */
  title: string
}

/** The cells of the dimension table: rel → dimension → free text. */
export type CompareCells = Record<string, Partial<Record<ReaderTemplateKey, string>>>

/**
 * Normalize a compare set: dedupe, drop non-strings and empty entries, cap at
 * COMPARE_MAX. Kept in order of first appearance.
 */
export function clampCompareSet(compareSet: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const rel of compareSet) {
    if (typeof rel !== 'string' || rel === '') continue
    if (seen.has(rel)) continue
    seen.add(rel)
    out.push(rel)
  }
  return out.slice(0, COMPARE_MAX)
}

/** Whether a set is ready to start a comparison (2..4 papers). */
export function isCompareReady(compareSet: readonly string[]): boolean {
  const clamped = clampCompareSet(compareSet)
  return clamped.length >= COMPARE_MIN && clamped.length <= COMPARE_MAX
}

/** Escape a pipe / newline so a cell survives a markdown table round-trip. */
export function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/** Basename of a rel path without its .pdf extension (a display title). */
export function titleFromRel(rel: string): string {
  const base = rel.split('/').pop() ?? rel
  return base.replace(/\.pdf$/i, '')
}

/**
 * Assemble a comparison document as markdown: a header listing every paper,
 * then ONE table whose rows are the dimensions and columns are the papers
 * (mirrors the on-screen dimension table: 行=维度、列=论文). Blank cells are
 * omitted (shown as '—') so the output stays readable.
 */
export function assembleComparisonMarkdown(
  papers: readonly ComparePaper[],
  cells: CompareCells,
  dimensions: readonly ReaderTemplateKey[] = COMPARE_DIMENSIONS,
  dimensionLabels: Partial<Record<ReaderTemplateKey, string>> = {},
): string {
  const out: string[] = []
  out.push('# 文献对比')
  out.push('')
  out.push(`对比 ${papers.length} 篇：`)
  out.push('')
  for (let index = 0; index < papers.length; index += 1) {
    const paper = papers[index]
    out.push(`${index + 1}. **${paper.title}**（${paper.rel}）`)
  }
  out.push('')
  const header = ['维度', ...papers.map((paper) => paper.title)].join(' | ')
  const divider = ['---', ...papers.map(() => '---')].join(' | ')
  out.push(`| ${header} |`)
  out.push(`| ${divider} |`)
  for (const dimension of dimensions) {
    const label = dimensionLabels[dimension] ?? dimension
    const cellsRow = papers.map((paper) => {
      const value = cells[paper.rel]?.[dimension] ?? ''
      return value === '' ? '—' : escapeCell(value)
    })
    out.push(`| ${escapeCell(label)} | ${cellsRow.join(' | ')} |`)
  }
  out.push('')
  return out.join('\n').trimEnd() + '\n'
}
