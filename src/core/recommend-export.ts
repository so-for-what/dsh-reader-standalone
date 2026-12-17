/**
 * Export one batch of recommender candidates as Markdown, CSV or BibTeX.
 *
 * Pure string builders — no DOM, no clipboard, no file system — so the panel can
 * offer all three formats with one code path and the shapes stay unit-testable.
 * The Markdown table is what a topic-selection report wants (score + verdict +
 * the model's fit note); the CSV is what a spreadsheet wants; the BibTeX is what
 * a reference manager wants.
 * @module dsh-reader/core/recommend-export
 */

import type { RecommenderCandidate } from './types.ts'

/** Supported export formats. */
export type CandidateExportFormat = 'markdown' | 'csv' | 'bibtex'

/** Every format, in the order the panel offers them. */
export const CANDIDATE_EXPORT_FORMATS: readonly CandidateExportFormat[] = ['markdown', 'csv', 'bibtex']

/** Escape one BibTeX field value (`%` starts a comment, `&`/`#` are operators). */
function bibtexValue(value: string): string {
  return value.replace(/([\\{}&%#])/g, '\\$1').trim()
}

/** First-author surname, used for the cite key. */
function surnameOf(authors: string): string {
  const first = authors.split(/[,;]| and\s+/i)[0]?.trim() ?? ''
  const tokens = first.split(/\s+/).filter((token) => token !== '')
  let surname = tokens.pop() ?? ''
  // A trailing single-letter token is a given-name initial; use the one before.
  if (surname.length <= 1 && tokens.length > 0) surname = tokens[tokens.length - 1]!
  return surname.replace(/[^A-Za-z]/g, '') || 'paper'
}

/**
 * Stable citation key for one candidate: surname + year + the id's tail.
 *
 * The id tail is what keeps two same-author same-year papers (common in a
 * single batch) from colliding — BibTeX silently drops duplicates.
 */
export function candidateCiteKey(candidate: RecommenderCandidate): string {
  const year = candidate.published.slice(0, 4).replace(/[^0-9]/g, '')
  const tail = candidate.id.replace(/[^A-Za-z0-9]/g, '').slice(-6)
  return `${surnameOf(candidate.authors).toLowerCase()}${year}${tail}`
}

/** One CSV field, quoted per RFC 4180 when it carries a delimiter or newline. */
function csvField(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

/** Markdown table of one batch, in the order shown on screen. */
export function candidatesToMarkdown(candidates: readonly RecommenderCandidate[]): string {
  const escape = (value: string): string => value.replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim()
  const rows = candidates.map((candidate) => [
    String(candidate.score),
    candidate.verdict ?? '',
    `[${escape(candidate.title)}](${candidate.url})`,
    escape(candidate.authors),
    escape(candidate.published),
    escape(candidate.reason),
  ].join(' | '))
  return [
    '| 分数 | 判定 | 标题 | 作者 | 日期 | 契合度说明 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${row} |`),
  ].join('\n')
}

/** CSV of one batch, with a stable header row. */
export function candidatesToCsv(candidates: readonly RecommenderCandidate[]): string {
  const header = ['score', 'verdict', 'title', 'authors', 'published', 'url', 'pdfUrl', 'reason', 'summary']
  const lines = candidates.map((candidate) => [
    String(candidate.score),
    candidate.verdict ?? '',
    candidate.title,
    candidate.authors,
    candidate.published,
    candidate.url,
    candidate.pdfUrl,
    candidate.reason,
    candidate.summary ?? '',
  ].map(csvField).join(','))
  return [header.join(','), ...lines].join('\n')
}

/** One arXiv-flavoured BibTeX entry per candidate. */
export function candidatesToBibtex(candidates: readonly RecommenderCandidate[]): string {
  return candidates.map((candidate) => {
    const fields: string[] = []
    if (candidate.authors !== '') fields.push(`  author = {${bibtexValue(candidate.authors)}}`)
    if (candidate.title !== '') fields.push(`  title = {${bibtexValue(candidate.title)}}`)
    const year = candidate.published.slice(0, 4)
    if (year !== '') fields.push(`  year = {${bibtexValue(year)}}`)
    const eprint = /\d{4}\.\d{4,5}(?:v\d+)?/.exec(candidate.id)
    if (eprint !== null) {
      fields.push(`  eprint = {${eprint[0]}}`)
      fields.push('  archivePrefix = {arXiv}')
    }
    if (candidate.venue !== undefined && candidate.venue !== '') fields.push(`  journal = {${bibtexValue(candidate.venue)}}`)
    if (candidate.url !== '') fields.push(`  url = {${bibtexValue(candidate.url)}}`)
    if (candidate.summary !== undefined && candidate.summary !== '') {
      fields.push(`  abstract = {${bibtexValue(candidate.summary)}}`)
    }
    return `@article{${candidateCiteKey(candidate)},\n${fields.join(',\n')}\n}`
  }).join('\n\n')
}

/** Render one batch in the requested format. */
export function exportCandidates(
  candidates: readonly RecommenderCandidate[],
  format: CandidateExportFormat,
): string {
  if (format === 'csv') return candidatesToCsv(candidates)
  if (format === 'bibtex') return candidatesToBibtex(candidates)
  return candidatesToMarkdown(candidates)
}

/** Suggested download file name for one format. */
export function exportFileName(format: CandidateExportFormat, stamp = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const day = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}`
  const ext = format === 'markdown' ? 'md' : format === 'csv' ? 'csv' : 'bib'
  return `找文章候选-${day}.${ext}`
}
