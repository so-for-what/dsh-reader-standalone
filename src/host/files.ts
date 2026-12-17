/**
 * In-place library file operations: move / copy / recycle-bin remove /
 * permanent expunge / markdown write. All writes are workspace-gated through
 * the same WorkspaceGate as the read paths, and path traversal is rejected.
 * Deletion is soft by default: files move into `library/.trash/` (relative
 * structure preserved, timestamp de-duplicated); permanent expunge is only
 * allowed on paths inside `.trash/`, so a mis-click can never destroy a
 * formal document with no way back.
 * @module dsh-reader/host/files
 */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { FORMAL_DIR_NAME, STAGING_DIR_NAME, TRASH_DIR_NAME } from '../core/library-layout.ts'
import type { ReaderEnvelope, ReaderError, ReaderErrorCode } from '../core/types.ts'
import { isPathInside, type WorkspaceGate } from './gate.ts'

// The layout constants live in core (the review index needs them too); they are
// re-exported here because that is where the file operations live.
export { FORMAL_DIR_NAME, STAGING_DIR_NAME, TRASH_DIR_NAME }

/**
 * Observer for library mutations.
 *
 * The collaborator is deliberately a plain callback object rather than a
 * service import: this module owns the file semantics, and the review index
 * (the only current subscriber) has to be able to watch without the two
 * modules importing each other. A throwing observer must never fail the file
 * operation it follows, so the caller guards every call.
 */
export interface FileOpObserver {
  /**
   * One library mutation finished.
   * @param cwd - the workspace the operation ran in.
   * @param touched - every rel path the operation affected (old AND new), so
   *   the observer can reconcile each governing index once.
   */
  changed(cwd: string, touched: readonly string[]): Promise<void> | void
}

/**
 * Hook for rewriting markdown *before* it lands on disk.
 *
 * The review index keeps two copies of the same one-line verdict (the 价值总表
 * cell and the 详评 bullet), and the copy has to happen on the save that carries
 * the edit — otherwise the document the operator just saved would come back
 * different from what he typed a moment later, or (worse) the other side would
 * win on the next automatic pass. So the transform runs before the write, and
 * the write persists its result; the save therefore carries the sync.
 *
 * Contract: a transformer may only rewrite text it understands, must be
 * idempotent, and a throwing transformer leaves the content untouched.
 */
export interface MarkdownTransformer {
  /**
   * @param cwd - the workspace being written in.
   * @param rel - library-relative path of the file.
   * @param content - the text the caller asked to store.
   * @param previous - the text currently on disk ('' when the file is new), so
   *   a whole-file save can be diffed to find out *which* half the operator
   *   actually edited — a textarea carries no such information by itself.
   * @returns the text to actually store (the input when it does not apply).
   */
  transform(
    cwd: string,
    rel: string,
    content: string,
    previous: string,
  ): string | Promise<string>
}

export type FileOpResult = {
  /** The new/effective relative path after the operation ('' when none). */
  path: string
}

const fail = (code: ReaderErrorCode, message: string): ReaderEnvelope<never> => ({ ok: false, error: { code, message } })
const ok = <T,>(value: T): ReaderEnvelope<T> => ({ ok: true, value })

/** Atomic write: temp file in the same directory, then rename. */
async function atomicWrite(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await fs.writeFile(tmp, content, 'utf8')
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** Lowercase extension of a rel path ('' when none). */
function extOf(value: string): string {
  const base = value.split('/').pop() ?? value
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/** Characters Windows forbids in a file/directory name (plus control chars). */
const WIN32_ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g

/** Win32 reserved device names — illegal as a file/dir name in any casing. */
const WIN32_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Make a *derived* name usable as a folder on the filesystem we run on.
 * Only Windows needs this, and only because a library can arrive from a
 * Linux/WSL machine where `:` or a trailing dot in a title was perfectly
 * legal: `Foo..pdf` → folder `Foo.` would fail, and `Foo: Bar` cannot be
 * created at all. Pass-through on every other platform.
 */
export function safeFolderName(name: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return name
  // Trailing dots/spaces are silently stripped by Win32 (and then the name we
  // asked for is not the name we get), so drop them ourselves.
  const replaced = name.replace(WIN32_ILLEGAL, '-').replace(/[. ]+$/, '')
  return WIN32_RESERVED.test(replaced) ? `_${replaced}` : replaced
}

/**
 * Workspace-gated in-place file operations for one library.
 */
export class FileOpsService {
  private readonly observers: readonly FileOpObserver[]

  constructor(
    private readonly gate: WorkspaceGate,
    observer?: FileOpObserver | readonly FileOpObserver[],
    private readonly transformer?: MarkdownTransformer,
  ) {
    this.observers = observer === undefined ? [] : Array.isArray(observer) ? [...observer] : [observer]
  }

  /**
   * Tell the observer what changed, best-effort.
   *
   * The file operation has already succeeded: index maintenance is a
   * convenience, and a broken index write must never make a successful move or
   * delete look like a failure to the user.
   */
  private async notify(cwd: string, touched: readonly string[]): Promise<void> {
    for (const observer of this.observers) {
      try {
        await observer.changed(cwd, touched)
      } catch (error) {
        console.error('[dsh-reader] file-operation observer failed', error)
      }
    }
  }

  /** Resolve a rel path inside the library root ('' = root), rejecting escapes. */
  private async resolve(cwd: string, rel: string): Promise<{ libDir: string; target: string } | { error: ReaderError }> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return { error: verdict.error }
    const libDir = path.join(verdict.canonical, 'library')
    const target = rel === '' ? libDir : path.resolve(libDir, rel)
    if (!isPathInside(libDir, target)) {
      return { error: { code: 'path-outside-root', message: 'path escapes the library root' } }
    }
    return { libDir, target }
  }

  /** Whether a rel path lives inside the recycle bin. */
  private isInTrash(rel: string): boolean {
    return rel === TRASH_DIR_NAME || rel.startsWith(`${TRASH_DIR_NAME}/`)
  }

  /** A destroyable unique rel path inside the trash (keeps the relative structure). */
  private trashTarget(libDir: string, rel: string): string {
    const unique = `${rel}-${Date.now()}-${randomBytes(3).toString('hex')}`
    return path.join(libDir, TRASH_DIR_NAME, unique)
  }

  /** Move a file or directory into another directory inside the library. */
  async move(cwd: string, src: string, dstDir: string): Promise<ReaderEnvelope<FileOpResult>> {
    const srcResolved = await this.resolve(cwd, src)
    if ('error' in srcResolved) return fail(srcResolved.error.code, srcResolved.error.message)
    const dstResolved = await this.resolve(cwd, dstDir)
    if ('error' in dstResolved) return fail(dstResolved.error.code, dstResolved.error.message)

    if (src === '' || dstDir === '') return fail('internal', 'invalid move paths')
    // The destination must be an existing directory.
    let dstStat
    try {
      dstStat = await fs.stat(dstResolved.target)
    } catch {
      return fail('not-found', 'destination directory does not exist')
    }
    if (!dstStat.isDirectory()) return fail('is-directory', 'destination must be a directory')

    const name = src.split('/').pop() ?? src
    const dest = path.join(dstResolved.target, name)
    // Reject moving a directory into itself.
    if (path.resolve(dest).startsWith(`${path.resolve(srcResolved.target)}${path.sep}`)) {
      return fail('internal', 'cannot move a directory into itself')
    }
    try {
      await fs.access(dest)
      return fail('internal', 'a file or directory with that name already exists in the destination')
    } catch {
      // Good: destination does not exist.
    }
    try {
      await fs.rename(srcResolved.target, dest)
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'move failed')
    }
    const moved = `${dstDir}/${name}`
    await this.notify(cwd, [src, moved])
    return ok({ path: moved })
  }

  /** Copy a file or directory into another directory inside the library. */
  async copy(cwd: string, src: string, dstDir: string): Promise<ReaderEnvelope<FileOpResult>> {
    const srcResolved = await this.resolve(cwd, src)
    if ('error' in srcResolved) return fail(srcResolved.error.code, srcResolved.error.message)
    const dstResolved = await this.resolve(cwd, dstDir)
    if ('error' in dstResolved) return fail(dstResolved.error.code, dstResolved.error.message)

    if (src === '' || dstDir === '') return fail('internal', 'invalid copy paths')
    let dstStat
    try {
      dstStat = await fs.stat(dstResolved.target)
    } catch {
      return fail('not-found', 'destination directory does not exist')
    }
    if (!dstStat.isDirectory()) return fail('is-directory', 'destination must be a directory')

    const name = src.split('/').pop() ?? src
    const dest = path.join(dstResolved.target, name)
    if (path.resolve(dest).startsWith(`${path.resolve(srcResolved.target)}${path.sep}`)) {
      return fail('internal', 'cannot copy a directory into itself')
    }
    try {
      await fs.access(dest)
      return fail('internal', 'a file or directory with that name already exists in the destination')
    } catch {
      // Good: destination does not exist.
    }
    try {
      const srcStat = await fs.stat(srcResolved.target)
      if (srcStat.isDirectory()) {
        await fs.cp(srcResolved.target, dest, { recursive: true })
      } else {
        await fs.copyFile(srcResolved.target, dest)
      }
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'copy failed')
    }
    const copied = `${dstDir}/${name}`
    await this.notify(cwd, [copied])
    return ok({ path: copied })
  }

  /**
   * Promote an item out of the staging area (`tmp/`) into its own per-article
   * folder under the formal archive (`正式/`), following the library layout
   * convention: the folder is named after the item basename (extension
   * stripped for files), so `tmp/foo-2607.12345.pdf` becomes
   * `正式/foo-2607.12345/foo-2607.12345.pdf`; a directory moves in whole.
   * The staging area's own README.md is never promoted, and the destination
   * folder must not already exist (the convention always creates a fresh one).
   */
  async promote(cwd: string, rel: string): Promise<ReaderEnvelope<FileOpResult>> {
    const resolved = await this.resolve(cwd, rel)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)

    if (rel === '' || rel === STAGING_DIR_NAME || this.isInTrash(rel)) {
      return fail('internal', 'nothing to promote')
    }
    if (!rel.startsWith(`${STAGING_DIR_NAME}/`)) return fail('internal', `only staging area (${STAGING_DIR_NAME}/) items can be promoted`)

    const name = rel.split('/').pop() ?? rel
    // The staging README documents the tmp/ area itself; it is never promoted.
    if (name.toLowerCase() === 'readme.md') return fail('internal', 'cannot promote the staging area README')

    let srcStat
    try {
      srcStat = await fs.stat(resolved.target)
    } catch {
      return fail('not-found', 'source does not exist')
    }

    const derived = srcStat.isDirectory() ? name : name.replace(/\.[^.]+$/, '')
    const folderName = safeFolderName(derived)
    if (folderName === '') return fail('internal', 'invalid item name')

    const articleDir = path.join(resolved.libDir, FORMAL_DIR_NAME, folderName)
    // The promotion target lives under 正式/ and the source under tmp/, so the
    // folder can never contain itself; the existence check below guards re-promotes.
    try {
      await fs.access(articleDir)
      return fail('internal', 'an article folder with that name already exists in 正式/')
    } catch {
      // Good: the article folder is free to create.
    }
    try {
      await fs.mkdir(path.join(resolved.libDir, FORMAL_DIR_NAME), { recursive: true })
      if (srcStat.isDirectory()) {
        await fs.rename(resolved.target, articleDir)
      } else {
        await fs.mkdir(articleDir, { recursive: false })
        await fs.rename(resolved.target, path.join(articleDir, name))
      }
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'promote failed')
    }
    const promoted = `${FORMAL_DIR_NAME}/${folderName}${srcStat.isDirectory() ? '' : `/${name}`}`
    await this.notify(cwd, [rel, promoted])
    return ok({ path: promoted })
  }

  /** Move a file or directory into the library recycle bin (soft delete). */
  async remove(cwd: string, rel: string): Promise<ReaderEnvelope<FileOpResult>> {
    const resolved = await this.resolve(cwd, rel)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    if (rel === '' || rel === TRASH_DIR_NAME) return fail('internal', 'cannot remove the library root or the trash')
    if (this.isInTrash(rel)) return fail('internal', 'use expunge to permanently delete trashed items')

    const dest = this.trashTarget(resolved.libDir, rel)
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.rename(resolved.target, dest)
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'move to trash failed')
    }
    await this.notify(cwd, [rel])
    return ok({ path: `${TRASH_DIR_NAME}/${rel}-${Date.now()}` })
  }

  /** Permanently delete a trashed file or directory (trash-only). */
  async expunge(cwd: string, rel: string): Promise<ReaderEnvelope<FileOpResult>> {
    const resolved = await this.resolve(cwd, rel)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    if (!this.isInTrash(rel) || rel === TRASH_DIR_NAME) {
      return fail('path-outside-root', 'only items inside library/.trash can be permanently deleted')
    }
    try {
      await fs.rm(resolved.target, { recursive: true, force: true })
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'expunge failed')
    }
    return ok({ path: '' })
  }

  /** Write markdown text into a library file (atomic, md-only). */
  async writeText(cwd: string, rel: string, content: string): Promise<ReaderEnvelope<FileOpResult>> {
    const resolved = await this.resolve(cwd, rel)
    if ('error' in resolved) return fail(resolved.error.code, resolved.error.message)
    if (extOf(rel) !== 'md') return fail('unsupported-type', 'only markdown files can be written')
    // The transform runs before the write, so the bytes on disk are the synced
    // version: re-reading the file then shows exactly what the other side got.
    // A broken transformer must never block the operator's own save.
    let text = content
    if (this.transformer !== undefined) {
      const previous = await fs.readFile(resolved.target, 'utf8').catch(() => '')
      try {
        text = await this.transformer.transform(cwd, rel, content, previous)
      } catch (error) {
        console.error('[dsh-reader] markdown transform failed', error)
        text = content
      }
    }
    try {
      await fs.mkdir(path.dirname(resolved.target), { recursive: true })
      await atomicWrite(resolved.target, text)
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'markdown write failed')
    }
    await this.notify(cwd, [rel])
    return ok({ path: rel })
  }
}
