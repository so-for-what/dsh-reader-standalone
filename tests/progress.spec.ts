/**
 * Reading-progress service tests: per-workspace persistence behind a gated
 * canonical cwd, partial-patch merging, and default-valued records.
 * @module dsh-reader/tests/progress
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ProgressService } from '../src/host/progress.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

let cwd: string
let service: ProgressService

beforeAll(async () => {
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-progress-'))
  await fs.mkdir(path.join(cwd, 'library'), { recursive: true })
  const gate: WorkspaceGate = async (c) => ({ ok: true, canonical: await fs.realpath(c) })
  service = new ProgressService(gate)
})

afterAll(async () => {
  await fs.rm(cwd, { recursive: true, force: true })
})

describe('progress service', () => {
  it('returns an empty map before any write', async () => {
    expect(await service.list(cwd)).toEqual({})
  })

  it('upserts one field at a time and merges partial patches', async () => {
    const reading = await service.upsert(cwd, 'papers/a.pdf', { status: 'reading' })
    expect(reading?.status).toBe('reading')
    expect(reading?.starred).toBe(false)
    expect(reading?.page).toBe(0)
    await service.upsert(cwd, 'papers/a.pdf', { starred: true })
    const withPage = await service.upsert(cwd, 'papers/a.pdf', { page: 12 })
    expect(withPage?.status).toBe('reading')
    expect(withPage?.starred).toBe(true)
    expect(withPage?.page).toBe(12)
    const all = await service.list(cwd)
    expect(all['papers/a.pdf']).toMatchObject({ rel: 'papers/a.pdf', status: 'reading', starred: true, page: 12 })
  })

  it('records page and status independently for different files', async () => {
    await service.upsert(cwd, 'b.md', { status: 'done', starred: true })
    const all = await service.list(cwd)
    expect(all['b.md']).toMatchObject({ status: 'done', starred: true })
    expect(all['papers/a.pdf']?.status).toBe('reading')
  })

  it('toggles the backlog flag independently and defaults it to false', async () => {
    await service.upsert(cwd, 'papers/a.pdf', { backlog: true })
    const inQueue = await service.list(cwd)
    expect(inQueue['papers/a.pdf']?.backlog).toBe(true)
    await service.upsert(cwd, 'papers/a.pdf', { backlog: false })
    const out = await service.list(cwd)
    expect(out['papers/a.pdf']?.backlog).toBe(false)
    expect(out['b.md']?.backlog).toBe(false)
  })

  it('drops a record whose file was deleted (observer reconcile, no ghosts)', async () => {
    await fs.mkdir(path.join(cwd, 'library/papers'), { recursive: true })
    await fs.writeFile(path.join(cwd, 'library/papers/gone.pdf'), 'x')
    await service.upsert(cwd, 'papers/gone.pdf', { status: 'done', page: 5 })
    expect(Object.keys(await service.list(cwd))).toContain('papers/gone.pdf')

    await fs.rm(path.join(cwd, 'library/papers/gone.pdf'))
    await service.observer().changed(cwd, ['papers/gone.pdf'])

    const after = await service.list(cwd)
    expect(after['papers/gone.pdf']).toBeUndefined()
    // Untouched records survive the reconcile.
    expect(after['b.md']).toMatchObject({ status: 'done' })
  })

  it('migrates a record to the new path when the file moved', async () => {
    await fs.mkdir(path.join(cwd, 'library/正式'), { recursive: true })
    await fs.mkdir(path.join(cwd, 'library/tmp'), { recursive: true })
    await fs.writeFile(path.join(cwd, 'library/tmp/moving.pdf'), 'y')
    await service.upsert(cwd, 'tmp/moving.pdf', { status: 'reading', page: 8, starred: true })

    await fs.rename(path.join(cwd, 'library/tmp/moving.pdf'), path.join(cwd, 'library/正式/moving.pdf'))
    await service.observer().changed(cwd, ['tmp/moving.pdf', '正式/moving.pdf'])

    const after = await service.list(cwd)
    expect(after['tmp/moving.pdf']).toBeUndefined()
    expect(after['正式/moving.pdf']).toMatchObject({ status: 'reading', page: 8, starred: true, rel: '正式/moving.pdf' })
  })
})
