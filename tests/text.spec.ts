/**
 * TextService tests with a stubbed LibraryService: host-side pdf.js text
 * extraction must return the text layer of the requested page range and clamp
 * to the real page count.
 */

import { describe, expect, it } from 'vitest'
import { TextService } from '../src/host/text.ts'
import type { LibraryService } from '../src/host/library.ts'

/** Minimal single-page PDF that pdf.js can parse and extract text from. */
const MINIMAL_PDF = [
  '%PDF-1.4',
  '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
  '4 0 obj<</Length 52>>stream',
  'BT/F1 12 Tf 20 100 Td(Hello Reader)Tj ET',
  'endstream endobj',
  '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
  'trailer<</Size 6/Root 1 0 R>>',
  '%%EOF',
].join('\n')

function stubLibrary(readFile: LibraryService['readFile']): LibraryService {
  return { readFile } as unknown as LibraryService
}

describe('TextService', () => {
  it('extracts the text layer of the requested single page', async () => {
    const data = new Uint8Array(new TextEncoder().encode(MINIMAL_PDF))
    const library = stubLibrary(async () => ({ ok: true, value: { data, mime: 'application/pdf', size: data.byteLength } }))
    const service = new TextService(library)
    const result = await service.extract('/ws', 'a.pdf', 1, 1)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.totalPages).toBe(1)
      expect(result.value.text).toContain('Hello Reader')
    }
  })

  it('skips extraction when the library read fails', async () => {
    const library = stubLibrary(async () => ({ ok: false, error: { code: 'not-found', message: 'no' } }))
    const service = new TextService(library)
    const result = await service.extract('/ws', 'missing.pdf', 1, 1)
    expect(result.ok).toBe(false)
  })

  it('rejects an invalid page range', async () => {
    const data = new Uint8Array(new TextEncoder().encode(MINIMAL_PDF))
    const library = stubLibrary(async () => ({ ok: true, value: { data, mime: 'application/pdf', size: data.byteLength } }))
    const service = new TextService(library)
    const result = await service.extract('/ws', 'a.pdf', 3, 1)
    expect(result.ok).toBe(false)
  })
})
