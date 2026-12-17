/**
 * Shared atomic JSON persistence for the reader's small per-workspace state
 * files (progress / readtime / glossary / chats / …).
 *
 * Why this exists: a bare `fs.writeFile` can leave a half-written file when the
 * process dies mid-write (or when the disk fills), and two concurrent updates
 * read-modify-write on the same file can drop each other's changes. Both are
 * silent — the next load just reads an empty store or loses a patch. Annotate
 * has done temp-file + rename since the beginning; the small JSON stores did
 * not. `writeJsonFile` gives them the same guarantee, and the optional
 * `mutation` helper serialises read-modify-write cycles per file so two
 * in-flight updates cannot interleave.
 * @module dsh-reader/host/atomic
 */

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

/** Atomically replace `file` with `bytes` (temp file in the same dir + rename). */
export async function atomicWrite(file: string, bytes: Uint8Array): Promise<void> {
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await fs.writeFile(tmp, bytes)
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** Atomically write JSON (UTF-8) to a state file, creating parent dirs. */
export async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await atomicWrite(file, new TextEncoder().encode(JSON.stringify(value)))
}

/** Best-effort read of one JSON state file (null when missing or corrupt). */
export async function readJsonFile(file: string): Promise<unknown> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

/**
 * A tiny per-file mutex so read-modify-write cycles on the same state file
 * cannot interleave: two concurrent `update`s queue and run one after the
 * other, each starting from the previous one's result. Contention on these
 * small files is rare; the serialisation only ever costs one microtask.
 */
const chains = new Map<string, Promise<unknown>>()

/** Run `mutate` against the file's current content, serialised per file. */
export function serializeWrite<T>(file: string, mutate: () => Promise<T>): Promise<T> {
  const previous = chains.get(file) ?? Promise.resolve()
  const run = previous.then(mutate, mutate)
  const tracked = run.finally(() => {
    if (chains.get(file) === tracked) chains.delete(file)
  })
  chains.set(file, tracked)
  return tracked
}
