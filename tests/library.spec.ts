/**
 * LibraryService behavior tests: listing filter/sort, missing-root report,
 * pdf byte serving, traversal rejection, and extension guarding.
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LibraryService } from '../src/host/library.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

let tmp: string
const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'dsh-reader-'))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

async function setupLibrary(): Promise<string> {
  const lib = path.join(tmp, 'library')
  await mkdir(path.join(lib, 'sub'), { recursive: true })
  await writeFile(path.join(lib, 'a.pdf'), '%PDF-1.4 fake')
  await writeFile(path.join(lib, 'b.notes.json'), '[]')
  await writeFile(path.join(lib, 'b.notes.md'), '# notes')
  await writeFile(path.join(lib, 'b.summary.md'), '# summary')
  await writeFile(path.join(lib, 'sub', 'c.pdf'), '%PDF-1.4 fake')
  await writeFile(path.join(lib, 'ignore.txt'), 'x')
  return lib
}

describe('LibraryService', () => {
  it('lists PDFs, markdown and directories, filtering other files, dirs first', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const result = await service.list(tmp, '')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.missing).toBe(false)
    const names = result.value.entries.map((entry) => entry.name)
    expect(names).toContain('a.pdf')
    expect(names).toContain('b.notes.md')
    expect(names).toContain('b.summary.md')
    expect(names).toContain('sub')
    expect(names).not.toContain('b.notes.json')
    expect(names).not.toContain('ignore.txt')
    expect(result.value.entries[0]?.kind).toBe('dir')
  })

  it('lists a subdirectory by relative path', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const result = await service.list(tmp, 'sub')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.entries.map((entry) => entry.name)).toEqual(['c.pdf'])
  })

  it('reports a missing library root without erroring', async () => {
    const service = new LibraryService(gate)
    const result = await service.list(tmp, '')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.missing).toBe(true)
    expect(result.value.entries).toEqual([])
  })

  it('reads a PDF as bytes with the application/pdf mime', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const result = await service.readFile(tmp, 'a.pdf')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.mime).toBe('application/pdf')
    expect(result.value.size).toBeGreaterThan(0)
  })

  it('reads markdown as text with the text/markdown mime and utf8 text', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const result = await service.readFile(tmp, 'b.summary.md')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.mime).toBe('text/markdown; charset=utf-8')
    expect(result.value.text).toBe('# summary')
  })

  it('opens a file for ranged serving without reading its bytes', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const result = await service.openFile(tmp, 'a.pdf')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.mime).toBe('application/pdf')
    expect(result.value.size).toBeGreaterThan(0)
    // The handle must point at a real path the route can stream from.
    expect(result.value.path.endsWith('a.pdf')).toBe(true)
  })

  it('applies the same gate to openFile', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const result = await service.openFile(tmp, '../outside.pdf')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('path-outside-root')
  })

  it('applies the same extension check to openFile', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const result = await service.openFile(tmp, 'ignore.txt')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('unsupported-type')
  })

  it('rejects traversal outside the library root', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const result = await service.readFile(tmp, '../outside.pdf')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('path-outside-root')
  })

  it('rejects unreadable extensions with unsupported-type', async () => {
    await setupLibrary()
    const service = new LibraryService(gate)
    const txt = await service.readFile(tmp, 'ignore.txt')
    expect(txt.ok).toBe(false)
    if (txt.ok) return
    expect(txt.error.code).toBe('unsupported-type')
  })
})