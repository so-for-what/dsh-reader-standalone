/**
 * OutlineService auto-outline tests with a stubbed LibraryService: font-size
 * heuristics must detect large-font headings among a uniform body, infer
 * numeric levels, and stay empty for body-only PDFs.
 */

import { describe, expect, it } from 'vitest'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { OutlineService } from '../src/host/outline.ts'
import type { LibraryService } from '../src/host/library.ts'

/** Build a one-page PDF with the given (size, text) draw blocks, top-down. */
async function buildOnePagePdf(blocks: Array<{ size: number; text: string }>): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const page = doc.addPage([600, 800])
  const font = await doc.embedFont(StandardFonts.Helvetica)
  // Start mid-page so the lines are not mistaken for a running header (the
  // auto-outline filter drops anything in the top/bottom band of the page).
  let y = 480
  for (const block of blocks) {
    page.drawText(block.text, { x: 50, y, size: block.size, font })
    y -= Math.max(block.size, 10) + 12
  }
  return new Uint8Array(await doc.save())
}

function stubLibrary(data: Uint8Array): LibraryService {
  return {
    readFile: async () => ({ ok: true as const, value: { data, mime: 'application/pdf', size: data.byteLength } }),
  } as unknown as LibraryService
}

const failLibrary: LibraryService = {
  readFile: async () => ({ ok: false as const, error: { code: 'not-found', message: 'no' } }),
} as unknown as LibraryService

describe('OutlineService.auto', () => {
  it('detects large-font headings and infers numeric levels', async () => {
    const data = await buildOnePagePdf([
      { size: 24, text: '1 Introduction' },
      { size: 18, text: '1.1 Background' },
      { size: 10, text: 'This is ordinary body text one.' },
      { size: 10, text: 'This is ordinary body text two.' },
      { size: 10, text: 'This is ordinary body text three.' },
    ])
    const service = new OutlineService(stubLibrary(data))
    const result = await service.auto('/ws', 'a.pdf')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const titles = result.value.rows.map((row) => `${row.level}:${row.title}`)
    expect(titles).toContain('1:1 Introduction')
    expect(titles).toContain('2:1.1 Background')
    expect(result.value.rows.every((row) => row.page === 1)).toBe(true)
  })

  it('returns no rows for a uniform body-size PDF', async () => {
    const data = await buildOnePagePdf([
      { size: 10, text: 'Just body text line one.' },
      { size: 10, text: 'Just body text line two.' },
      { size: 10, text: 'Just body text line three.' },
    ])
    const service = new OutlineService(stubLibrary(data))
    const result = await service.auto('/ws', 'a.pdf')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.rows).toHaveLength(0)
  })

  it('surfaces library read failures', async () => {
    const service = new OutlineService(failLibrary)
    const result = await service.auto('/ws', 'missing.pdf')
    expect(result.ok).toBe(false)
  })
})
