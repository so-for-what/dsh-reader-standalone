/**
 * Summary service: persists the AI-generated markdown summary of a PDF's
 * in-place annotations to `<pdf>.summary.md`. Annotations themselves now live
 * inside the PDF (see annotate.ts); this file only owns the summary sidecar.
 * Writes are gated like the read routes — only inside the workspace's library
 * directory.
 * @module dsh-reader/host/notes
 */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { NotesSaveResult, PdfAnnotationView, ReaderEnvelope, ReaderError, ReaderErrorCode } from '../core/types.ts'
import { isPathInside, type WorkspaceGate } from './gate.ts'
import { LIBRARY_DIR_NAME } from './library.ts'

const fail = (code: ReaderErrorCode, message: string): ReaderEnvelope<never> => ({ ok: false, error: { code, message } })
const ok = <T,>(value: T): ReaderEnvelope<T> => ({ ok: true, value })

/** One resolved PDF summary layout. */
interface ResolvedPdf {
  pdfPath: string
  target: string
}

/** Atomic write: temp file in the same directory, then rename. */
async function atomicWrite(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await fs.writeFile(tmp, content, 'utf8')
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** One annotation grouped by page (stable sort key). */
interface PageGroup {
  page: number
  items: PdfAnnotationView[]
}

/** Human label for one annotation kind (used in the markdown export). */
function kindLabel(kind: PdfAnnotationView['kind']): string {
  if (kind === 'highlight') return '高亮'
  if (kind === 'underline') return '划线'
  return '批注'
}

/**
 * Build the markdown export for a PDF's annotations, grouped by page then in
 * insertion order. Highlights/underlines carry their selected quote; comments
 * carry their note text. Emits a stable header with the source pdf basename.
 */
export function buildAnnotationsMarkdown(pdfName: string, annotations: PdfAnnotationView[]): string {
  const byPage = new Map<number, PdfAnnotationView[]>()
  for (const annotation of annotations) {
    const list = byPage.get(annotation.page)
    if (list === undefined) byPage.set(annotation.page, [annotation])
    else list.push(annotation)
  }
  const pages: PageGroup[] = [...byPage.entries()]
    .map(([page, items]) => ({ page, items }))
    .sort((a, b) => a.page - b.page)

  const out: string[] = []
  out.push(`# ${pdfName} 标注导出`)
  out.push('')
  out.push(`- **来源文件**: ${pdfName}`)
  out.push(`- **标注总数**: ${annotations.length}`)
  out.push(`- **导出时间**: ${new Date().toISOString().slice(0, 10)}`)
  out.push('')
  for (const group of pages) {
    out.push(`## 第 ${group.page} 页`)
    out.push('')
    for (const item of group.items) {
      const label = kindLabel(item.kind)
      const body = item.kind === 'comment' ? (item.comment ?? '') : (item.quote ?? '')
      out.push(`- **[${label}]** ${body.replaceAll('\n', ' ')}`)
    }
    out.push('')
  }
  return out.join('\n').trimEnd() + '\n'
}

/**
 * Workspace-gated summary access for one library PDF.
 */
export class NotesService {
  constructor(private readonly gate: WorkspaceGate) {}

  /** Resolve the pdf + summary paths, gated and traversal-checked. */
  private async resolve(cwd: string, pdf: string): Promise<ResolvedPdf | { error: ReaderError }> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return { error: { code: verdict.error.code, message: verdict.error.message } }
    if (!/\.pdf$/i.test(pdf)) {
      return { error: { code: 'unsupported-type', message: 'only pdf files can carry a summary' } }
    }
    const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME)
    const pdfPath = path.resolve(libDir, pdf)
    if (!isPathInside(libDir, pdfPath)) {
      return { error: { code: 'path-outside-root', message: 'path escapes the library root' } }
    }
    return { pdfPath, target: pdf.split('/').pop() ?? pdf }
  }

  /** Persist a generated summary to `<pdf>.summary.md`. */
  async writeSummary(cwd: string, pdf: string, markdown: string): Promise<ReaderEnvelope<NotesSaveResult>> {
    const resolved = await this.resolve(cwd, pdf)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    const summaryPath = resolved.pdfPath.replace(/\.pdf$/i, '.summary.md')
    try {
      await atomicWrite(summaryPath, markdown)
    } catch {
      return fail('internal', 'summary write failed')
    }
    return ok({ file: `${resolved.target.replace(/\.pdf$/i, '.summary.md')}`, savedAt: Date.now() })
  }

  /** Persist an annotation export to `<pdf>.annotations.md`. */
  async writeExport(cwd: string, pdf: string, markdown: string): Promise<ReaderEnvelope<NotesSaveResult>> {
    const resolved = await this.resolve(cwd, pdf)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    const exportPath = resolved.pdfPath.replace(/\.pdf$/i, '.annotations.md')
    try {
      await atomicWrite(exportPath, markdown)
    } catch {
      return fail('internal', 'export write failed')
    }
    return ok({ file: `${resolved.target.replace(/\.pdf$/i, '.annotations.md')}`, savedAt: Date.now() })
  }
}