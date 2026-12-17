/**
 * Candidate export builders (Markdown / CSV / BibTeX): the shapes a topic
 * report, a spreadsheet and a reference manager each need.
 * @module dsh-reader/tests/recommend-export
 */

import { describe, expect, it } from 'vitest'
import {
  candidateCiteKey,
  candidatesToBibtex,
  candidatesToCsv,
  candidatesToMarkdown,
  exportCandidates,
  exportFileName,
} from '../src/core/recommend-export.ts'
import type { RecommenderCandidate } from '../src/core/types.ts'

function candidate(over: Partial<RecommenderCandidate> = {}): RecommenderCandidate {
  return {
    id: '2607.12345v1',
    source: 'arxiv',
    title: 'GelStereo Tip: A Spherical Fingertip Visuotactile Sensor',
    authors: 'Alice Zhang, Bob Li',
    published: '2026-07-01',
    url: 'https://arxiv.org/abs/2607.12345v1',
    pdfUrl: 'https://arxiv.org/pdf/2607.12345v1',
    reason: '做的是仿真到真机的触觉迁移，正对你的仿真需求',
    score: 88,
    verdict: 'high',
    summary: '提出把触觉仿真数据迁移到真实传感器的方法。',
    ...over,
  }
}

describe('markdown export', () => {
  it('renders a table with the score, verdict, link and fit note', () => {
    const out = candidatesToMarkdown([candidate()])
    expect(out.split('\n')[0]).toContain('| 分数 | 判定 | 标题 |')
    expect(out).toContain('| 88 | high |')
    expect(out).toContain('[GelStereo Tip: A Spherical Fingertip Visuotactile Sensor](https://arxiv.org/abs/2607.12345v1)')
    expect(out).toContain('做的是仿真到真机的触觉迁移')
  })

  it('escapes pipes and newlines so a cell cannot break the table', () => {
    const out = candidatesToMarkdown([candidate({ title: 'A | B', reason: 'first\nsecond' })])
    const row = out.split('\n')[2]!
    expect(row).toContain('A \\| B')
    expect(row).toContain('first second')
    // Six columns declared (the escaped pipe must not add one).
    expect(out.split('\n')[0]!.split('|')).toHaveLength(8)
  })
})

describe('csv export', () => {
  it('quotes fields containing a comma, quote or newline', () => {
    const out = candidatesToCsv([candidate({ authors: 'Zhang, Alice', reason: 'he said "yes"' })])
    const lines = out.split('\n')
    expect(lines[0]).toBe('score,verdict,title,authors,published,url,pdfUrl,reason,summary')
    expect(lines[1]).toContain('"Zhang, Alice"')
    expect(lines[1]).toContain('"he said ""yes"""')
  })

  it('keeps one row per candidate', () => {
    const out = candidatesToCsv([candidate({ id: 'a' }), candidate({ id: 'b' })])
    expect(out.split('\n')).toHaveLength(3)
  })
})

describe('bibtex export', () => {
  it('builds a cite key from the surname, year and id tail', () => {
    expect(candidateCiteKey(candidate())).toBe('zhang20262345v1')
    // No authors: still a usable key rather than a crash.
    expect(candidateCiteKey(candidate({ authors: '' }))).toBe('paper20262345v1')
  })

  it('emits an arXiv-flavoured entry per candidate', () => {
    const out = candidatesToBibtex([candidate()])
    expect(out).toContain('@article{zhang20262345v1,')
    expect(out).toContain('author = {Alice Zhang, Bob Li}')
    expect(out).toContain('year = {2026}')
    expect(out).toContain('eprint = {2607.12345v1}')
    expect(out).toContain('archivePrefix = {arXiv}')
    expect(out).toContain('url = {https://arxiv.org/abs/2607.12345v1}')
  })

  it('escapes characters bibtex cannot take raw', () => {
    const out = candidatesToBibtex([candidate({ title: 'Cats & {dogs}: 100% #1' })])
    expect(out).toContain('title = {Cats \\& \\{dogs\\}: 100\\% \\#1}')
  })

  it('separates entries with a blank line', () => {
    const out = candidatesToBibtex([candidate({ id: '1' }), candidate({ id: '2' })])
    expect(out.split('\n\n')).toHaveLength(2)
  })
})

describe('format dispatch', () => {
  it('routes each format and names the file', () => {
    expect(exportCandidates([candidate()], 'csv')).toContain('score,verdict')
    expect(exportCandidates([candidate()], 'bibtex')).toContain('@article{')
    expect(exportCandidates([candidate()], 'markdown')).toContain('| --- |')
    const day = new Date(2026, 8, 30)
    expect(exportFileName('markdown', day)).toBe('找文章候选-20260930.md')
    expect(exportFileName('csv', day)).toBe('找文章候选-20260930.csv')
    expect(exportFileName('bibtex', day)).toBe('找文章候选-20260930.bib')
  })

  it('handles an empty batch', () => {
    expect(candidatesToMarkdown([]).split('\n')).toHaveLength(2)
    expect(candidatesToCsv([]).split('\n')).toHaveLength(1)
    expect(candidatesToBibtex([])).toBe('')
  })
})
