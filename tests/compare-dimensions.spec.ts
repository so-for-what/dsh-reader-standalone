/**
 * Tests for the compare-view pure helpers: compare-set normalization (dedupe /
 * cap / readiness) and the markdown comparison document assembler (header,
 * dimension tables, cell escaping).
 * @module dsh-reader/tests/compare-dimensions
 */

import { describe, expect, it } from 'vitest'
import {
  COMPARE_MAX,
  COMPARE_MIN,
  COMPARE_SURVEY_DIMENSIONS,
  assembleComparisonMarkdown,
  clampCompareSet,
  compareDimensionsFor,
  escapeCell,
  isCompareReady,
  titleFromRel,
  type CompareCells,
} from '../src/client/compare-dimensions.ts'

describe('compareDimensionsFor', () => {
  it('returns the paper dimension set for paper, the survey set for survey', () => {
    expect(compareDimensionsFor('paper')).toEqual(['method', 'experiment', 'contribution', 'limitation'])
    expect(compareDimensionsFor('survey')).toEqual(COMPARE_SURVEY_DIMENSIONS)
    expect(compareDimensionsFor('survey')).not.toContain('experiment')
    expect(compareDimensionsFor('survey').every((key) => key.startsWith('survey_'))).toBe(true)
  })
})

describe('clampCompareSet', () => {
  it('dedupes and drops empties, preserving first-appearance order', () => {
    expect(clampCompareSet(['a.pdf', 'b.pdf', 'a.pdf', '', 'c.pdf'])).toEqual(['a.pdf', 'b.pdf', 'c.pdf'])
  })

  it('caps the set at 4', () => {
    const input = ['1.pdf', '2.pdf', '3.pdf', '4.pdf', '5.pdf']
    expect(clampCompareSet(input)).toHaveLength(COMPARE_MAX)
    expect(clampCompareSet(input)).toEqual(['1.pdf', '2.pdf', '3.pdf', '4.pdf'])
  })
})

describe('isCompareReady', () => {
  it('is ready for 2..4 distinct papers', () => {
    expect(isCompareReady(['a.pdf', 'b.pdf'])).toBe(true)
    expect(isCompareReady(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'])).toBe(true)
  })

  it('is not ready below the minimum', () => {
    expect(isCompareReady([])).toBe(false)
    expect(isCompareReady(['a.pdf'])).toBe(false)
  })

  it('is judged on the clamped set (5 picks → 4 used → ready)', () => {
    expect(isCompareReady(['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf'])).toBe(true)
  })
})

describe('titleFromRel / escapeCell', () => {
  it('derives a display title from a rel path', () => {
    expect(titleFromRel('正式/foo-2607.1/foo-2607.1.pdf')).toBe('foo-2607.1')
    expect(titleFromRel('tmp/x.pdf')).toBe('x')
  })

  it('escapes pipes and newlines in table cells', () => {
    expect(escapeCell('a | b')).toBe('a \\| b')
    expect(escapeCell('line1\nline2')).toBe('line1 line2')
  })
})

describe('assembleComparisonMarkdown', () => {
  const papers = [{ rel: 'a.pdf', title: 'Alpha' }, { rel: 'b.pdf', title: 'Beta' }]
  const cells: CompareCells = {
    'a.pdf': { method: 'M1', experiment: 'E1', contribution: 'C1', limitation: 'L1' },
    'b.pdf': { method: 'M2' },
  }
  const labels = { method: '方法', experiment: '实验', contribution: '贡献', limitation: '局限' }

  it('emits a header listing every paper', () => {
    const md = assembleComparisonMarkdown(papers, cells, ['method'], { method: '方法' })
    expect(md).toContain('# 文献对比')
    expect(md).toContain('**Alpha**（a.pdf）')
    expect(md).toContain('**Beta**（b.pdf）')
  })

  it('builds one table with dimensions as rows and papers as columns', () => {
    const md = assembleComparisonMarkdown(papers, cells, ['method'], { method: '方法' })
    const tableLines = md.split('\n').filter((line) => line.startsWith('|'))
    // header + divider + one row per dimension
    expect(tableLines).toHaveLength(3)
    expect(tableLines[0]).toContain('维度')
    expect(tableLines[0]).toContain('Alpha')
    expect(tableLines[0]).toContain('Beta')
    expect(tableLines[2]).toContain('M1')
    expect(tableLines[2]).toContain('M2')
  })

  it('renders blank cells as a dash', () => {
    const md = assembleComparisonMarkdown(papers, cells, ['experiment'], { experiment: '实验' })
    // Beta has no experiment cell → its column shows a dash
    expect(md).toContain('| 实验 | E1 | — |')
  })

  it('accepts arbitrary dimension subsets and labels, one row each', () => {
    const md = assembleComparisonMarkdown(papers, cells, ['method', 'contribution'], { method: '方法', contribution: '贡献' })
    const rows = md.split('\n').filter((line) => line.startsWith('| 方法') || line.startsWith('| 贡献'))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('M1')
    expect(rows[1]).toContain('C1')
  })

  it('assembles a survey comparison with survey labels and survey cells', () => {
    const surveyCells: CompareCells = {
      'a.pdf': { survey_scope: 'covers tactile', survey_taxonomy: 'by modality' },
      'b.pdf': { survey_scope: 'covers manipulation' },
    }
    const labels: Partial<Record<string, string>> = {
      survey_scope: '覆盖范围',
      survey_taxonomy: '分类体系',
    }
    const md = assembleComparisonMarkdown(papers, surveyCells, COMPARE_SURVEY_DIMENSIONS, labels)
    expect(md).toContain('| 覆盖范围 | covers tactile | covers manipulation |')
    expect(md).toContain('| 分类体系 | by modality | — |')
    // header + divider + one row per survey dimension
    const rows = md.split('\n').filter((line) => line.startsWith('| '))
    expect(rows).toHaveLength(2 + COMPARE_SURVEY_DIMENSIONS.length)
    // unlabeled survey dimensions fall back to their raw keys
    expect(md).toContain('survey_comparison')
    expect(md).toContain('survey_challenges')
  })
})
