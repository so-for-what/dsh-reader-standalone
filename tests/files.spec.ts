/**
 * FileOpsService behavior tests: move / copy / soft delete (recycle bin) /
 * permanent expunge (trash-only) / markdown write, plus traversal rejection.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileOpsService, FORMAL_DIR_NAME, TRASH_DIR_NAME, safeFolderName } from '../src/host/files.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

let tmp: string
const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'dsh-reader-files-'))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

/** Create the library root plus a couple of files/dirs and a staging area. */
async function setupLibrary(): Promise<string> {
  const lib = path.join(tmp, 'library')
  await mkdir(path.join(lib, 'dir-a'), { recursive: true })
  await writeFile(path.join(lib, 'a.pdf'), '%PDF-1.4 fake')
  await writeFile(path.join(lib, 'note.md'), '# note')
  await writeFile(path.join(lib, 'dir-a', 'b.pdf'), '%PDF-1.4 fake')
  await mkdir(path.join(lib, 'tmp'), { recursive: true })
  await writeFile(path.join(lib, 'tmp', 'surgical-2607.12345.pdf'), '%PDF-1.4 fake')
  await writeFile(path.join(lib, 'tmp', 'README.md'), '# tmp staging area')
  return lib
}

describe('FileOpsService', () => {
  it('moves a file into another directory', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.move(tmp, 'a.pdf', 'dir-a')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(existsSync(path.join(tmp, 'library', 'a.pdf'))).toBe(false)
    expect(existsSync(path.join(tmp, 'library', 'dir-a', 'a.pdf'))).toBe(true)
    expect(result.value.path).toBe('dir-a/a.pdf')
  })

  it('moves a directory into another directory', async () => {
    await setupLibrary()
    await mkdir(path.join(tmp, 'library', 'dir-b'), { recursive: true })
    const service = new FileOpsService(gate)
    const result = await service.move(tmp, 'dir-a', 'dir-b')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(existsSync(path.join(tmp, 'library', 'dir-b', 'dir-a', 'b.pdf'))).toBe(true)
  })

  it('rejects moving into a non-existent destination', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.move(tmp, 'a.pdf', 'nope')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('not-found')
  })

  it('rejects moving a directory into itself', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.move(tmp, 'dir-a', 'dir-a')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('internal')
  })

  it('copies a file into another directory, keeping the source', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.copy(tmp, 'a.pdf', 'dir-a')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(existsSync(path.join(tmp, 'library', 'a.pdf'))).toBe(true)
    expect(existsSync(path.join(tmp, 'library', 'dir-a', 'a.pdf'))).toBe(true)
  })

  it('rejects copying onto an existing name', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.copy(tmp, 'a.pdf', 'dir-a') // b.pdf already there? no; copy twice
    expect(result.ok).toBe(true)
    const second = await service.copy(tmp, 'a.pdf', 'dir-a')
    expect(second.ok).toBe(false)
    if (second.ok) return
    expect(second.error.code).toBe('internal')
  })

  it('soft-deletes to the library recycle bin', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.remove(tmp, 'a.pdf')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(existsSync(path.join(tmp, 'library', 'a.pdf'))).toBe(false)
    // Something now lives inside library/.trash
    const trash = path.join(tmp, 'library', TRASH_DIR_NAME)
    expect(existsSync(trash)).toBe(true)
    const entries = await readDirNames(trash)
    expect(entries.length).toBeGreaterThan(0)
  })

  it('rejects soft-deleting an item that is already trashed', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const first = await service.remove(tmp, 'a.pdf')
    expect(first.ok).toBe(true)
    // Find the trashed rel path
    const trash = path.join(tmp, 'library', TRASH_DIR_NAME)
    const entries = await readDirNames(trash)
    const trashedRel = `${TRASH_DIR_NAME}/${entries[0]}`
    const second = await service.remove(tmp, trashedRel)
    expect(second.ok).toBe(false)
    if (second.ok) return
    expect(second.error.code).toBe('internal')
  })

  it('permanently expunges a trashed item', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const first = await service.remove(tmp, 'a.pdf')
    expect(first.ok).toBe(true)
    const trash = path.join(tmp, 'library', TRASH_DIR_NAME)
    const entries = await readDirNames(trash)
    const trashedRel = `${TRASH_DIR_NAME}/${entries[0]}`
    const result = await service.expunge(tmp, trashedRel)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(await readDirNames(trash)).toEqual([])
  })

  it('rejects expunging a non-trash path', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.expunge(tmp, 'a.pdf')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('path-outside-root')
  })

  it('writes markdown into a library file (atomic)', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.writeText(tmp, 'note.md', '# updated\n- item')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const content = await readFile(path.join(tmp, 'library', 'note.md'), 'utf8')
    expect(content).toContain('# updated')
  })

  it('rejects writing non-markdown extensions', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.writeText(tmp, 'a.pdf', 'nope')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('unsupported-type')
  })

  it('rejects traversal outside the library root on move', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.move(tmp, 'a.pdf', '../outside')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('path-outside-root')
  })

  it('promotes a staging file into its own 正式/ article folder', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.promote(tmp, 'tmp/surgical-2607.12345.pdf')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(existsSync(path.join(tmp, 'library', 'tmp', 'surgical-2607.12345.pdf'))).toBe(false)
    expect(existsSync(path.join(tmp, 'library', FORMAL_DIR_NAME, 'surgical-2607.12345', 'surgical-2607.12345.pdf'))).toBe(true)
    expect(result.value.path).toContain('surgical-2607.12345')
  })

  it('promotes a staging directory wholesale', async () => {
    await setupLibrary()
    await mkdir(path.join(tmp, 'library', 'tmp', 'notes'), { recursive: true })
    await writeFile(path.join(tmp, 'library', 'tmp', 'notes', 'note.md'), '# n')
    const service = new FileOpsService(gate)
    const result = await service.promote(tmp, 'tmp/notes')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(existsSync(path.join(tmp, 'library', 'tmp', 'notes'))).toBe(false)
    expect(existsSync(path.join(tmp, 'library', FORMAL_DIR_NAME, 'notes', 'note.md'))).toBe(true)
  })

  it('rejects promoting a non-staging path', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const result = await service.promote(tmp, 'a.pdf')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('internal')
  })

  it('rejects promoting the staging root or its README', async () => {
    await setupLibrary()
    const service = new FileOpsService(gate)
    const root = await service.promote(tmp, 'tmp')
    expect(root.ok).toBe(false)
    const readme = await service.promote(tmp, 'tmp/README.md')
    expect(readme.ok).toBe(false)
    if (readme.ok) return
    expect(readme.error.code).toBe('internal')
  })

  it('rejects promoting onto an existing article folder', async () => {
    await setupLibrary()
    await mkdir(path.join(tmp, 'library', FORMAL_DIR_NAME, 'surgical-2607.12345'), { recursive: true })
    const service = new FileOpsService(gate)
    const result = await service.promote(tmp, 'tmp/surgical-2607.12345.pdf')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('internal')
  })
})

/**
 * The library may arrive from a Linux/WSL machine, where a title could legally
 * contain `:` (or end in a dot). The promoted folder name is *derived*, so it
 * has to be made usable on the filesystem we actually run on.
 */
describe('safeFolderName', () => {
  it('is a pass-through off Windows (a colon was legal there)', () => {
    expect(safeFolderName('TacFlex: Multimode', 'linux')).toBe('TacFlex: Multimode')
    expect(safeFolderName('Foo.', 'darwin')).toBe('Foo.')
  })

  it('replaces characters Windows forbids in a folder name', () => {
    expect(safeFolderName('TacFlex: Multimode', 'win32')).toBe('TacFlex- Multimode')
    expect(safeFolderName('Why?/How*', 'win32')).toBe('Why--How-')
    expect(safeFolderName('a<b>c|d"e', 'win32')).toBe('a-b-c-d-e')
  })

  it('drops the trailing dot/space Win32 would silently strip', () => {
    expect(safeFolderName('Foo.', 'win32')).toBe('Foo')
    expect(safeFolderName('Foo ', 'win32')).toBe('Foo')
    expect(safeFolderName('Foo..', 'win32')).toBe('Foo')
  })

  it('escapes Win32 reserved device names', () => {
    expect(safeFolderName('CON', 'win32')).toBe('_CON')
    expect(safeFolderName('lpt1', 'win32')).toBe('_lpt1')
    expect(safeFolderName('console', 'win32')).toBe('console')
  })
})

/** Read the entry names of a directory (throws when absent). */
async function readDirNames(dir: string): Promise<string[]> {
  return (await import('node:fs/promises')).readdir(dir)
}
