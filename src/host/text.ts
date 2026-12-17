/**
 * Full-text extraction for the reader's AI sidebar. The browser renders the
 * current page with pdf.js but must not be responsible for pulling whole
 * documents / page ranges into memory to feed the model — the host does that
 * with the same pdf.js library (legacy node build), gated exactly like the
 * other /dsh-reader routes. `getTextContent` extracts the embedded text layer
 * and does not depend on standard-font data, so most PDFs work out of the box.
 * @module dsh-reader/host/text
 */

import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ReaderEnvelope, ReaderError, ReaderErrorCode } from '../core/types.ts'
import type { LibraryService } from './library.ts'

const fail = (code: ReaderErrorCode, message: string): ReaderEnvelope<never> => ({ ok: false, error: { code, message } })
const ok = <T,>(value: T): ReaderEnvelope<T> => ({ ok: true, value })

/** Extracted plain text of one continuous page range. */
export interface PdfTextResult {
  /** Total page count of the document (clamped range end). */
  totalPages: number
  /** The concatenated plain text, one block per page. */
  text: string
}

/** Minimal typing of the pdf.js text content item we join. */
interface TextItemLike {
  str: string
  hasEOL?: boolean
}

/** Join pdf.js text items into readable plain text (EOL → newline). */
function joinTextItems(items: TextItemLike[]): string {
  let out = ''
  for (const item of items) {
    out += item.str
    out += item.hasEOL === true ? '\n' : ' '
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** Lazily resolve the pdf.js legacy node build (bundled absent, resolved at runtime). */
let pdfModulePromise: Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')> | null = null
export function loadPdfJs(): Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')> {
  if (pdfModulePromise === null) {
    const require = createRequire(import.meta.url)
    const modulePath = require.resolve('pdfjs-dist/legacy/build/pdf.mjs')
    pdfModulePromise = import(pathToFileURL(modulePath).href) as Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>
  }
  return pdfModulePromise
}

/**
 * Workspace-gated full-text extraction for one library PDF.
 */
export class TextService {
  constructor(private readonly library: LibraryService) {}

  /** Extract a 1-based inclusive page range (from ≤ to). */
  async extract(cwd: string, pdf: string, from: number, to: number): Promise<ReaderEnvelope<PdfTextResult>> {
    const read = await this.library.readFile(cwd, pdf)
    if (!read.ok) return fail(read.error.code, read.error.message)
    if (from < 1 || to < from) return fail('internal', 'invalid page range')

    let doc: import('pdfjs-dist/legacy/build/pdf.mjs').PDFDocumentProxy
    try {
      const pdfjs = await loadPdfJs()
      doc = await pdfjs.getDocument({ data: read.value.data, cMapPacked: true }).promise
    } catch (error) {
      return fail('internal', 'pdf text extraction failed')
    }

    try {
      const last = Math.min(to, doc.numPages)
      const blocks: string[] = []
      for (let page = from; page <= last; page += 1) {
        try {
          const pdfPage = await doc.getPage(page)
          const content = await pdfPage.getTextContent()
          const items = content.items as unknown as TextItemLike[]
          blocks.push(`--- Page ${page} ---\n${joinTextItems(items)}`)
        } catch {
          // A page that fails extraction is skipped; the rest still answers.
          blocks.push(`--- Page ${page} ---`)
        }
      }
      return ok<PdfTextResult>({ totalPages: doc.numPages, text: blocks.join('\n\n') })
    } finally {
      void doc.destroy().catch(() => {})
    }
  }
}

/** Extract a 1-based inclusive page range (from ≤ to). **/
