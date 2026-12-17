/**
 * In-place PDF annotation service: writes highlight / underline / text-comment
 * annotations directly into the PDF file (single-file, reversible via delete),
 * instead of keeping sidecar files. Writes are workspace-gated and atomic.
 * @module dsh-reader/host/annotate
 */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFObject, PDFString } from 'pdf-lib'
import type { AnnotationKind, PdfAnnotationView, ReaderEnvelope, ReaderError, ReaderErrorCode } from '../core/types.ts'
import { isPathInside, type WorkspaceGate } from './gate.ts'
import { LIBRARY_DIR_NAME } from './library.ts'

const fail = (code: ReaderErrorCode, message: string): ReaderEnvelope<never> => ({ ok: false, error: { code, message } })
const ok = <T,>(value: T): ReaderEnvelope<T> => ({ ok: true, value })

/** One annotation to write into the PDF. */
export interface PdfAnnotationInput {
  /** 1-based page. */
  page: number
  kind: AnnotationKind
  /** Opaque client-generated id, stored as the PDF annotation /NM name. */
  id: string
  /** Bounding box in PDF space [x0, y0, x1, y1]. */
  rect: [number, number, number, number]
  /** Highlight/underline quad points (8 numbers, counter-clockwise). */
  quadpoints?: number[]
  /** Comment text (text annotations only). */
  comment?: string
  /** Selected source text (highlight/underline only), stored as /Contents. */
  quote?: string
  /** Hex color for highlight/underline ('#RRGGBB'); falls back to the kind default. */
  color?: string
}

/** Resolve the library pdf path, gated and traversal-checked. */
interface ResolvedPdf {
  pdfPath: string
}

/** Convert a pdf-lib PDFArray (or a plain JS array) into numbers. */
function toNumberArray(value: unknown): number[] | null {
  if (value instanceof PDFArray) {
    const out: number[] = []
    for (const element of value.asArray()) {
      const el = element as { asNumber?: () => number }
      out.push(typeof el.asNumber === 'function' ? el.asNumber() : NaN)
    }
    return out.every((n) => Number.isFinite(n)) ? out : null
  }
  if (Array.isArray(value)) {
    return value.every((n) => typeof n === 'number' && Number.isFinite(n)) ? (value as number[]) : null
  }
  return null
}

function asRect(value: unknown, fallback: [number, number, number, number]): [number, number, number, number] {
  const arr = toNumberArray(value)
  if (arr === null || arr.length !== 4) return fallback
  return arr as [number, number, number, number]
}

/** Decode an annotation /Contents into plain text, tolerating string and name forms. */
function decodeContents(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const candidate = value as { decodeText?: () => string }
  if (typeof candidate.decodeText === 'function') return candidate.decodeText()
  const text = String(value)
  // Legacy annotations stored the text as a PDF name (/escaped#20form):
  // strip the leading slash and unescape #xx sequences.
  if (text.startsWith('/')) {
    return text.slice(1).replace(/#([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  }
  return text
}

/** Atomic write: temp file in the same directory, then rename. */
async function atomicWrite(file: string, bytes: Uint8Array): Promise<void> {
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await fs.writeFile(tmp, bytes)
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** Color per annotation kind, as the PDF /C array (RGB 0-1). */
const KIND_COLOR: Record<AnnotationKind, number[]> = {
  highlight: [1, 0.84, 0.2],
  underline: [0.94, 0.33, 0.31],
  comment: [1, 0.9, 0.4],
}

/** Encode annotation free text; CJK goes through UTF-16BE so it round-trips. */
function encodePdfText(text: string): PDFString | PDFHexString {
  if (/^[\u0000-\u007F]*$/.test(text)) return PDFString.of(text)
  return PDFHexString.fromText(text)
}

/** Convert '#RRGGBB' to a PDF /C array (RGB 0-1); null when invalid. */
function hexToRgb01(hex: string | undefined): number[] | null {
  if (typeof hex !== 'string') return null
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (match === null) return null
  const value = Number.parseInt(match[1], 16)
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255]
}

/** Convert a PDF /C array (RGB 0-1) back to '#RRGGBB'. */
function rgb01ToHex(values: number[]): string | null {
  if (values.length < 3) return null
  const clamp = (n: number): number => Math.round(Math.min(Math.max(n, 0), 1) * 255)
  return `#${[clamp(values[0]), clamp(values[1]), clamp(values[2])].map((n) => n.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Workspace-gated in-place annotation access.
 */
export class AnnotateService {
  constructor(private readonly gate: WorkspaceGate) {}

  /** Resolve the pdf path, gated and traversal-checked. */
  private async resolve(cwd: string, pdf: string): Promise<ResolvedPdf | { error: ReaderError }> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return { error: { code: verdict.error.code, message: verdict.error.message } }
    if (!/\.pdf$/i.test(pdf)) {
      return { error: { code: 'unsupported-type', message: 'only pdf files can be annotated' } }
    }
    const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME)
    const pdfPath = path.resolve(libDir, pdf)
    if (!isPathInside(libDir, pdfPath)) {
      return { error: { code: 'path-outside-root', message: 'path escapes the library root' } }
    }
    return { pdfPath }
  }

  /** Read one PDF document (throws on missing file). */
  private async loadDocument(pdfPath: string): Promise<import('pdf-lib').PDFDocument> {
    const bytes = await fs.readFile(pdfPath)
    return PDFDocument.load(bytes)
  }

  /** Write one annotation into the PDF and save it in place. */
  async add(cwd: string, pdf: string, input: PdfAnnotationInput): Promise<ReaderEnvelope<{ id: string; savedAt: number }>> {
    const resolved = await this.resolve(cwd, pdf)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    try {
      const doc = await this.loadDocument(resolved.pdfPath)
      const pageIndex = Math.max(0, Math.min(Math.floor(input.page) - 1, doc.getPageCount() - 1))
      const page = doc.getPage(pageIndex)
      const dict: Record<string, string | number | number[] | boolean | PDFString | PDFHexString> = {
        Type: 'Annot',
        Subtype: input.kind === 'comment' ? 'Text' : input.kind === 'underline' ? 'Underline' : 'Highlight',
        Rect: input.rect,
        C: hexToRgb01(input.color) ?? KIND_COLOR[input.kind],
        NM: input.id,
        T: 'dsh-reader',
        M: `D:${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}Z`,
        F: 4,
      }
      if (input.kind !== 'comment' && Array.isArray(input.quadpoints) && input.quadpoints.length % 8 === 0) {
        dict.QuadPoints = input.quadpoints
      }
      if (input.kind === 'comment' && typeof input.comment === 'string') {
        // Explicit string object so a bare text is never mistaken for a PDF
        // name; encodePdfText routes CJK through UTF-16BE.
        dict.Contents = encodePdfText(input.comment)
      } else if (input.kind !== 'comment' && typeof input.quote === 'string' && input.quote !== '') {
        dict.Contents = encodePdfText(input.quote)
      }
      const ref = page.node.context.register(page.node.context.obj(dict as never))
      const annots = page.node.Annots()
      if (annots !== undefined) {
        // Drop corrupt references (xref/ObjStm holes from prior pdf-lib
        // rewrites) while appending; this fragile-cleanup keeps the save from
        // carrying a dangling pointer that would break the next list().
        const context = page.node.context
        const clean: PDFObject[] = []
        for (const item of annots.asArray()) {
          try {
            const existing = context.lookup(item, PDFDict)
            if (existing === undefined) continue
            clean.push(item)
          } catch {
            // Unreadable annot pointer: skip it (self-heal on this save).
          }
        }
        clean.push(ref)
        page.node.set(PDFName.of('Annots'), context.obj(clean))
      } else {
        page.node.set(PDFName.of('Annots'), page.node.context.obj([ref]))
      }
      const out = await doc.save()
      await atomicWrite(resolved.pdfPath, out)
      return ok({ id: input.id, savedAt: Date.now() })
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'annotation write failed')
    }
  }

  /** Update the /Contents text of one annotation (keeps position/mark intact). */
  async update(cwd: string, pdf: string, id: string, contents: string): Promise<ReaderEnvelope<{ updated: boolean; savedAt: number }>> {
    const resolved = await this.resolve(cwd, pdf)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    try {
      const doc = await this.loadDocument(resolved.pdfPath)
      const context = doc.context
      let updated = false
      for (let pageIndex = 0; pageIndex < doc.getPageCount(); pageIndex += 1) {
        const annots = doc.getPage(pageIndex).node.Annots()
        if (annots === undefined) continue
        for (const item of annots.asArray()) {
          let dict: PDFDict
          try {
            dict = context.lookup(item, PDFDict)
          } catch {
            continue
          }
          if (dict === undefined) continue
          const name = dict.get(PDFName.of('NM'))
          if (name === undefined || String(name).replace(/^\//, '') !== id) continue
          dict.set(PDFName.of('Contents'), encodePdfText(contents))
          updated = true
        }
      }
      if (updated) {
        const out = await doc.save()
        await atomicWrite(resolved.pdfPath, out)
      }
      return ok({ updated, savedAt: Date.now() })
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'annotation update failed')
    }
  }

  /** Remove the annotation with the given /NM id and save the PDF in place. */
  async remove(cwd: string, pdf: string, id: string): Promise<ReaderEnvelope<{ removed: boolean; savedAt: number }>> {
    const resolved = await this.resolve(cwd, pdf)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    try {
      const doc = await this.loadDocument(resolved.pdfPath)
      const context = doc.context
      let removed = false
      for (let pageIndex = 0; pageIndex < doc.getPageCount(); pageIndex += 1) {
        const page = doc.getPage(pageIndex)
        const annots = page.node.Annots()
        if (annots === undefined) continue
        const kept: PDFObject[] = []
        for (const item of annots.asArray()) {
          // A corrupt annot reference (xref/ObjStm hole) cannot be decoded;
          // treat it as a match so the pointer is dropped and the save below
          // rewrites a clean Annots array (self-healing the damaged PDF).
          let dict: PDFDict | undefined
          try {
            dict = context.lookup(item, PDFDict)
          } catch {
            removed = true
            continue
          }
          if (dict === undefined) {
            removed = true
            continue
          }
          const name = dict.get(PDFName.of('NM'))
          if (name !== undefined && String(name).replace(/^\//, '') === id) {
            removed = true
          } else {
            kept.push(item)
          }
        }
        page.node.set(PDFName.of('Annots'), context.obj(kept))
      }
      if (removed) {
        const out = await doc.save()
        await atomicWrite(resolved.pdfPath, out)
      }
      return ok({ removed, savedAt: Date.now() })
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'annotation removal failed')
    }
  }

  /** List every annotation across all pages. */
  async list(cwd: string, pdf: string): Promise<ReaderEnvelope<PdfAnnotationView[]>> {
    const resolved = await this.resolve(cwd, pdf)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    try {
      const doc = await this.loadDocument(resolved.pdfPath)
      const context = doc.context
      const out: PdfAnnotationView[] = []
      for (let pageIndex = 0; pageIndex < doc.getPageCount(); pageIndex += 1) {
        const annots = doc.getPage(pageIndex).node.Annots()
        if (annots === undefined) continue
        for (const item of annots.asArray()) {
          // A corrupt annot reference (e.g. an ObjStm/xref hole left after a
          // pdf-lib rewrite) makes lookup throw. Isolate it so one bad entry
          // can never take down the whole listing — the readable annotations
          // still render, and the caller sees them instead of a hard failure.
          let dict: PDFDict
          try {
            dict = context.lookup(item, PDFDict)
          } catch {
            continue
          }
          if (dict === undefined) continue
          const subtype = String(dict.get(PDFName.of('Subtype'))).replace(/^\//, '')
          const kind: PdfAnnotationView['kind'] = subtype === 'Underline' ? 'underline' : subtype === 'Text' ? 'comment' : 'highlight'
          const id = dict.get(PDFName.of('NM'))
          if (id === undefined) continue
          const rect = asRect(dict.get(PDFName.of('Rect')), [0, 0, 0, 0])
          const quadpointValues = toNumberArray(dict.get(PDFName.of('QuadPoints')))
          const quadpoints = quadpointValues !== null ? quadpointValues.slice(0, 16) : undefined
          const contentsRaw = dict.get(PDFName.of('Contents'))
          const contents = decodeContents(contentsRaw)
          const colorValues = toNumberArray(dict.get(PDFName.of('C')))
          const color = kind === 'comment' || colorValues === null ? undefined : rgb01ToHex(colorValues) ?? undefined
          out.push({
            id: String(id).replace(/^\//, ''),
            page: pageIndex + 1,
            kind,
            rect,
            quadpoints: quadpoints?.length ? quadpoints as number[] : undefined,
            color,
            ...(kind === 'comment' ? { comment: contents } : { quote: contents }),
          })
        }
      }
      return ok(out)
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'annotation listing failed')
    }
  }
}