/**
 * Knowledge-base pure helpers (shared): group a paper's markdown notes
 * (`<base>.summary.md` / `<base>.annotations.md` / same-dir `评价.md`) under
 * its article, decide which papers count as "read" for the ask-only-over-read
 * mode, and assemble the whole library's notes into one cohesive knowledge-
 * base markdown document. No Node or DOM APIs — fully unit-testable.
 * @module dsh-reader/core/knowledge
 */

import type { ReaderReadStatus } from './types.ts'

/** The directory the generated knowledge-base file lives in. */
export const KNOWLEDGE_DIR = '知识库'

/** A flat library file with its content already read. */
export interface KbRawFile {
  /** rel path relative to the library root. */
  rel: string
  /** basename (extension included). */
  name: string
  kind: 'pdf' | 'md'
  /** Reading status of the owning article ('' for non-articles). */
  status: ReaderReadStatus
  /** Text content ('' when the file could not be read). */
  content: string
}

/** One markdown note belonging to an article. */
export interface KbNote {
  name: string
  content: string
}

/** One article with its notes, plus its reading status. */
export interface KbArticle {
  rel: string
  title: string
  status: ReaderReadStatus
  notes: KbNote[]
}

/** The collection shape the knowledge-base panel renders. */
export interface KbCollection {
  articles: KbArticle[]
}

/** Which statuses count as "read" for the KB ask mode. */
export function isReadStatus(status: ReaderReadStatus | undefined | null): boolean {
  return status === 'reading' || status === 'done'
}

/** The directory part of a rel path ('' at the library root). */
function dirOf(rel: string): string {
  const index = rel.lastIndexOf('/')
  return index > 0 ? rel.slice(0, index) : ''
}

/** Basename without a .pdf / .md extension (the pairing key). */
function baseOf(name: string): string {
  return name.replace(/\.(pdf|md)$/i, '')
}

/** Whether a name is a grouped sidecar note (summary/annotations/review). */
export function isGroupedNote(name: string): boolean {
  return /\.summary\.md$/i.test(name) || /\.annotations\.md$/i.test(name) || name.toLowerCase() === '评价.md'
}

/**
 * Pair every file into articles + their notes. Articles (PDFs) with at least
 * one grouped note become entries; unlinked notes are omitted. Sidecars match
 * `<base>.summary.md` / `<base>.annotations.md` in the article's own directory,
 * plus a same-directory `评价.md`.
 */
export function groupKbArticles(files: readonly KbRawFile[]): KbArticle[] {
  const pdfs = files.filter((file) => file.kind === 'pdf')
  const mds = files.filter((file) => file.kind === 'md')
  const articles: KbArticle[] = []
  for (const pdf of pdfs) {
    const adir = dirOf(pdf.rel)
    const abase = baseOf(pdf.name)
    const notes = mds
      .filter((note) => {
        if (dirOf(note.rel) !== adir) return false
        if (note.name.toLowerCase() === '评价.md') return true
        const key = note.name.replace(/\.(summary|annotations)\.md$/i, '')
        return note.name !== key && key === abase
      })
      .map((note) => ({ name: note.name, content: note.content }))
      .sort((a, b) => a.name.localeCompare(b.name))
    if (notes.length === 0) continue
    articles.push({ rel: pdf.rel, title: baseOf(pdf.name), status: pdf.status, notes })
  }
  return articles.sort((a, b) => a.rel.localeCompare(b.rel))
}

/** Cap a single note's content kept in the KB output. */
const NOTE_BUDGET = 60_000

/** One assembled section of a note inside the KB document. */
function renderNote(note: KbNote): string {
  const body = note.content.length > NOTE_BUDGET
    ? `${note.content.slice(0, NOTE_BUDGET)}\n\n[…笔记过长，已截断……]`
    : note.content
  const heading = `### ${note.name}`
  const clean = body.replace(/^#{1,3}\s+.*$/m, '') === '' ? body : body
  return `${heading}\n\n${clean.trim()}\n`
}

/** A short status label for the KB document. */
function statusLabel(status: ReaderReadStatus): string {
  if (status === 'reading') return '在读'
  if (status === 'done') return '读完'
  return '未读'
}

/** Assemble every article's notes into one knowledge-base markdown document. */
export function assembleKnowledgeBaseMarkdown(
  articles: readonly KbArticle[],
  title = '阅读知识库',
): string {
  const out: string[] = []
  out.push(`# ${title}`)
  out.push('')
  out.push('由 dsh-reader 自动汇总：每篇已读论文的 summary / 批注 / 评价。')
  out.push('')
  out.push(`共整理 ${articles.length} 篇文章。`)
  out.push('')
  out.push('## 目录')
  out.push('')
  for (let index = 0; index < articles.length; index += 1) {
    const article = articles[index]
    out.push(`${index + 1}. [${article.title}](#${article.title.replace(/[^\w\u4e00-\u9fff-]/g, '').replace(/ /g, '-')})（${statusLabel(article.status)}）`)
  }
  out.push('')
  for (const article of articles) {
    out.push(`## ${article.title}`)
    out.push('')
    out.push(`- **文件**: ${article.rel}`)
    out.push(`- **状态**: ${statusLabel(article.status)} · **笔记**: ${article.notes.length} 条`)
    out.push('')
    for (const note of article.notes) {
      out.push(renderNote(note))
    }
  }
  return out.join('\n').trimEnd() + '\n'
}

/** Count aggregated articles / notes (for UI labels). */
export function kbStats(articles: readonly KbArticle[]): { articles: number; notes: number; read: number } {
  let notes = 0
  let read = 0
  for (const article of articles) {
    notes += article.notes.length
    if (isReadStatus(article.status)) read += 1
  }
  return { articles: articles.length, notes, read }
}
