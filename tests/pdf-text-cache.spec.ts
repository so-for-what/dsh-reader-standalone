import { readPdfTextCache, writePdfTextCache, trimPdfTextCache } from '../src/host/pdf-text-cache.ts'
import { describe, it, expect } from 'vitest'
import { promises as fs } from 'node:fs'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Use an isolated temp dir: the cache lives under the HOME's .dsh storages, and
// a real workspace path would tie the test to one machine.
const CWD = fsSync.mkdtempSync(path.join(os.tmpdir(), 'dsh-reader-cache-test-'))
const PDF = 'tmp/cache-test-1796733639823.pdf'

describe('pdf text cache', () => {
  it('returns undefined before anything is written', async () => {
    expect(await readPdfTextCache(CWD, PDF, 1000, 42)).toBeUndefined()
  })

  it('round-trips a value for a matching fingerprint', async () => {
    const value = { section: 'refs', entries: [{ index: 1, raw: 'x' }], found: 'heading' as const }
    await writePdfTextCache(CWD, PDF, 1000, 42, value)
    expect(await readPdfTextCache(CWD, PDF, 1000, 42)).toEqual(value)
  })

  it('misses when the mtime changes', async () => {
    await writePdfTextCache(CWD, PDF, 2000, 42, { a: 1 })
    expect(await readPdfTextCache(CWD, PDF, 2001, 42)).toBeUndefined()
  })

  it('misses when the size changes', async () => {
    await writePdfTextCache(CWD, PDF, 3000, 42, { a: 1 })
    expect(await readPdfTextCache(CWD, PDF, 3000, 43)).toBeUndefined()
  })

  it('never throws on a corrupt entry', async () => {
    await writePdfTextCache(CWD, PDF, 4000, 42, { a: 1 })
    const dir = path.join(os.homedir(), '.dsh', 'storages', 'dsh-reader', 'pdf-text-cache')
    const names = await fs.readdir(dir)
    await Promise.all(names.map((n) => fs.writeFile(path.join(dir, n), 'not json', 'utf8')))
    expect(await readPdfTextCache(CWD, PDF, 4000, 42)).toBeUndefined()
  })
})
