/**
 * NotesService behavior tests: summary sidecar write, traversal rejection,
 * and non-pdf rejection.
 */

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildAnnotationsMarkdown, NotesService } from '../src/host/notes.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'
import type { PdfAnnotationView } from '../src/core/types.ts'

let tmp: string
const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'dsh-reader-notes-'))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('NotesService', () => {
  it('writes a summary sidecar next to the pdf', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    const service = new NotesService(gate)
    const result = await service.writeSummary(tmp, 'a.pdf', '# summary\n- point')
    expect(result.ok).toBe(true)
    const markdown = await readFile(path.join(tmp, 'library', 'a.summary.md'), 'utf8')
    expect(markdown).toContain('# summary')
  })

  it('rejects traversal outside the library', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    const service = new NotesService(gate)
    const result = await service.writeSummary(tmp, '../x.pdf', '# x')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('path-outside-root')
  })

  it('rejects non-pdf summary targets', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    const service = new NotesService(gate)
    const result = await service.writeSummary(tmp, 'a.txt', '# x')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('unsupported-type')
  })

  it('writes an annotation export sidecar next to the pdf', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    const service = new NotesService(gate)
    const markdown = buildAnnotationsMarkdown('a.pdf', [
      { id: '1', page: 1, kind: 'highlight', rect: [0, 0, 1, 1], quote: 'hello world', color: '#FFD54F' },
      { id: '2', page: 2, kind: 'comment', rect: [0, 0, 1, 1], comment: 'note text' },
      { id: '3', page: 1, kind: 'underline', rect: [0, 0, 1, 1], quote: 'underlined', color: '#EF5350' },
    ])
    const result = await service.writeExport(tmp, 'a.pdf', markdown)
    expect(result.ok).toBe(true)
    const file = await readFile(path.join(tmp, 'library', 'a.annotations.md'), 'utf8')
    expect(file).toContain('# a.pdf 标注导出')
    expect(file).toContain('**标注总数**: 3')
    expect(file).toContain('## 第 1 页')
    expect(file).toContain('**[高亮]** hello world')
    expect(file).toContain('**[划线]** underlined')
    expect(file).toContain('## 第 2 页')
    expect(file).toContain('**[批注]** note text')
  })

  it('export orders pages ascending and skips empty ones', () => {
    const markdown = buildAnnotationsMarkdown('a.pdf', [
      { id: '1', page: 3, kind: 'highlight', rect: [0, 0, 1, 1], quote: 'c', color: '#FFD54F' },
      { id: '2', page: 1, kind: 'highlight', rect: [0, 0, 1, 1], quote: 'a', color: '#FFD54F' },
    ])
    expect(markdown.indexOf('## 第 1 页')).toBeLessThan(markdown.indexOf('## 第 3 页'))
    expect(markdown).not.toContain('## 第 2 页')
  })
})