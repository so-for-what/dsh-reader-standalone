/**
 * AnnotateService behavior tests: in-place add / list / remove round-trip on a
 * generated PDF, plus traversal and non-pdf rejection.
 */

import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PDFDocument, PDFName, PDFRef } from 'pdf-lib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AnnotateService } from '../src/host/annotate.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

let tmp: string
const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'dsh-reader-annotate-'))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

async function createPdf(file: string): Promise<void> {
  const doc = await PDFDocument.create()
  doc.addPage([612, 792])
  const bytes = await doc.save()
  await writeFile(file, bytes)
}

describe('AnnotateService', () => {
  it('adds, lists and removes an in-place highlight', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    await createPdf(path.join(tmp, 'library', 'a.pdf'))
    const service = new AnnotateService(gate)

    const add = await service.add(tmp, 'a.pdf', {
      page: 1,
      kind: 'highlight',
      id: 'a1',
      rect: [72, 720, 374.76, 744],
      quadpoints: [72, 744, 374.76, 744, 374.76, 720, 72, 720],
      quote: 'selected source text',
      color: '#ff0000',
    })
    expect(add.ok).toBe(true)

    const list = await service.list(tmp, 'a.pdf')
    expect(list.ok).toBe(true)
    if (!list.ok) return
    const annotation = list.value.find((item) => item.id === 'a1')
    expect(annotation?.kind).toBe('highlight')
    expect(annotation?.page).toBe(1)
    expect(annotation?.quote).toBe('selected source text')
    expect(annotation?.color).toBe('#ff0000')
    // The rect must round-trip (the toggle de-dup relies on matching it).
    expect(annotation?.rect[0]).toBeCloseTo(72)
    expect(annotation?.rect[1]).toBeCloseTo(720)
    expect(annotation?.rect[2]).toBeCloseTo(374.76)
    expect(annotation?.rect[3]).toBeCloseTo(744)
    expect(annotation?.quadpoints?.length).toBe(8)

    const remove = await service.remove(tmp, 'a.pdf', 'a1')
    expect(remove.ok).toBe(true)
    if (!remove.ok) return
    expect(remove.value.removed).toBe(true)

    const listAfter = await service.list(tmp, 'a.pdf')
    expect(listAfter.ok).toBe(true)
    if (!listAfter.ok) return
    expect(listAfter.value).toHaveLength(0)
  })

  it('round-trips a CJK comment without mojibake', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    await createPdf(path.join(tmp, 'library', 'a.pdf'))
    const service = new AnnotateService(gate)
    await service.add(tmp, 'a.pdf', { page: 1, kind: 'comment', id: 'zh1', rect: [72, 720, 100, 740], comment: '测试注释 中文' })

    const list = await service.list(tmp, 'a.pdf')
    expect(list.ok).toBe(true)
    if (!list.ok) return
    const annotation = list.value.find((item) => item.id === 'zh1')
    expect(annotation?.kind).toBe('comment')
    expect(annotation?.comment).toBe('测试注释 中文')
  })

  it('updates the text of one annotation in place', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    await createPdf(path.join(tmp, 'library', 'a.pdf'))
    const service = new AnnotateService(gate)
    await service.add(tmp, 'a.pdf', { page: 1, kind: 'comment', id: 'c1', rect: [72, 720, 100, 740], comment: 'old note' })

    const update = await service.update(tmp, 'a.pdf', 'c1', 'new note text')
    expect(update.ok).toBe(true)
    if (!update.ok) return
    expect(update.value.updated).toBe(true)

    const list = await service.list(tmp, 'a.pdf')
    expect(list.ok).toBe(true)
    if (!list.ok) return
    const annotation = list.value.find((item) => item.id === 'c1')
    expect(annotation?.kind).toBe('comment')
    expect(annotation?.comment).toBe('new note text')
  })

  it('rejects traversal outside the library', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    const service = new AnnotateService(gate)
    const result = await service.add(tmp, '../x.pdf', { page: 1, kind: 'highlight', id: 'a1', rect: [0, 0, 1, 1] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('path-outside-root')
  })

  it('rejects non-pdf targets', async () => {
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    const service = new AnnotateService(gate)
    const result = await service.list(tmp, 'a.txt')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('unsupported-type')
  })

  it('lists past a dangling annot reference (self-healing read)', async () => {
    // Reproduce the reported "注释完没看见标记" failure: a PDF whose Annots
    // array carries a pointer to an object that does not exist (xref/ObjStm
    // hole after a pdf-lib rewrite). Before the fix, context.lookup threw and
    // the whole /dsh-reader/annotations call failed, so the reader showed no
    // annotations at all.
    await mkdir(path.join(tmp, 'library'), { recursive: true })
    const file = path.join(tmp, 'library', 'a.pdf')
    const create = await PDFDocument.create()
    const page = create.addPage([612, 792])
    const ref = page.node.context.register(page.node.context.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: [72, 720, 200, 740], NM: 'good', C: [1, 0.84, 0.2],
    }))
    const annots = page.node.Annots()
    if (annots === undefined) {
      page.node.set(PDFName.of('Annots'), create.context.obj([]))
    }
    page.node.Annots()!.push(ref)
    // A dangling pointer to an object that does not exist (the corrupt-PDF case).
    page.node.Annots()!.push(PDFRef.of(99999))
    await writeFile(file, await create.save())

    const service = new AnnotateService(gate)

    // list must not blow up; the readable annotation still shows.
    const list = await service.list(tmp, 'a.pdf')
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect(list.value.some((item) => item.id === 'good')).toBe(true)

    // remove of the good annotation also self-heals: it drops the dangling
    // pointer too, so a subsequent list stays clean.
    const remove = await service.remove(tmp, 'a.pdf', 'good')
    expect(remove.ok).toBe(true)
    if (!remove.ok) return
    expect(remove.value.removed).toBe(true)

    const listAfter = await service.list(tmp, 'a.pdf')
    expect(listAfter.ok).toBe(true)
    if (!listAfter.ok) return
    expect(listAfter.value).toHaveLength(0)
  })
})