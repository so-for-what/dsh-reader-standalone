/**
 * Disk cache for PDF text extraction.
 *
 * Why this exists: `ReferencesService.extract()` re-reads and re-parses a PDF
 * from scratch on every call. The citation graph walks EVERY PDF in the
 * library, so one panel open re-parsed the whole library — measured at 3.4–15.4
 * seconds for 13 papers / 174 MB, on every open. The parse result only depends
 * on the file bytes, so caching it keyed by (mtimeMs, size) turns the second and
 * every later call into a file read.
 *
 * The key includes mtime and size, never the path alone: a re-downloaded or
 * re-annotated PDF keeps its name but changes those, and a stale reference list
 * would silently mislabel citations.
 *
 * Cache failures never affect extraction — every path here degrades to a miss.
 * @module dsh-reader/host/pdf-text-cache
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Cached value: the reference list as JSON plus the fingerprint it came from. */
interface CacheEnvelope<T> {
  version: 1
  mtimeMs: number
  size: number
  value: T
}

/** Bump when the extraction output shape changes, so old entries stop matching. */
const CACHE_VERSION = 1

/** Bounded so a large library cannot grow the cache without limit. */
const MAX_ENTRIES = 2000

/** Directory holding the cache files, under the DSH home. */
function cacheDir(): string {
  return path.join(os.homedir(), '.dsh', 'storages', 'dsh-reader', 'pdf-text-cache')
}

/** One cache file per (workspace, pdf) pair; the fingerprint lives inside. */
function cachePath(cwd: string, pdf: string): string {
  const hash = createHash('sha1').update(cwd).update('\u0000').update(pdf).digest('hex').slice(0, 24)
  return path.join(cacheDir(), `${hash}.json`)
}

/**
 * Read a cached value when it still matches the PDF's current fingerprint.
 * @param cwd - canonical workspace path.
 * @param pdf - library-relative PDF path.
 * @param mtimeMs - current mtime of the file on disk.
 * @param size - current byte size of the file on disk.
 * @returns the cached value, or undefined on any miss or mismatch.
 */
export async function readPdfTextCache<T>(
  cwd: string,
  pdf: string,
  mtimeMs: number,
  size: number,
): Promise<T | undefined> {
  try {
    const raw = await fs.readFile(cachePath(cwd, pdf), 'utf8')
    const parsed = JSON.parse(raw) as CacheEnvelope<T>
    if (parsed.version !== CACHE_VERSION) return undefined
    // Both halves must match: editors can rewrite a PDF at the same size, and
    // a size-only check would serve the previous reference list.
    if (parsed.mtimeMs !== mtimeMs || parsed.size !== size) return undefined
    return parsed.value
  } catch {
    return undefined
  }
}

/**
 * Persist a value for the given fingerprint. Best-effort: write failures are
 * swallowed so a read-only or full disk cannot break extraction.
 * @param cwd - canonical workspace path.
 * @param pdf - library-relative PDF path.
 * @param mtimeMs - mtime the value was derived from.
 * @param size - size the value was derived from.
 * @param value - JSON-serializable extraction result.
 */
export async function writePdfTextCache<T>(
  cwd: string,
  pdf: string,
  mtimeMs: number,
  size: number,
  value: T,
): Promise<void> {
  try {
    await fs.mkdir(cacheDir(), { recursive: true })
    const envelope: CacheEnvelope<T> = { version: CACHE_VERSION, mtimeMs, size, value }
    const target = cachePath(cwd, pdf)
    // Atomic replace: a torn write would be read back as a corrupt entry that
    // never matches again, permanently costing a re-parse.
    const tmp = `${target}.${process.pid}.tmp`
    await fs.writeFile(tmp, JSON.stringify(envelope), 'utf8')
    await fs.rename(tmp, target)
  } catch {
    // Cache is an optimization; losing it must never surface to the reader.
  }
}

/**
 * Drop cache entries beyond {@link MAX_ENTRIES}, oldest first.
 *
 * Called opportunistically after a write; the cap only matters for a library
 * that has been re-downloaded thousands of times.
 */
export async function trimPdfTextCache(): Promise<void> {
  try {
    const dir = cacheDir()
    const names = await fs.readdir(dir)
    const files = names.filter((name) => name.endsWith('.json'))
    if (files.length <= MAX_ENTRIES) return
    const stats = await Promise.all(files.map(async (name) => {
      const abs = path.join(dir, name)
      try {
        const stat = await fs.stat(abs)
        return { abs, mtimeMs: stat.mtimeMs }
      } catch {
        return null
      }
    }))
    const live = stats.filter((entry): entry is { abs: string; mtimeMs: number } => entry !== null)
    live.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const excess = live.slice(0, live.length - MAX_ENTRIES)
    await Promise.all(excess.map((entry) => fs.unlink(entry.abs).catch(() => {})))
  } catch {
    // Trimming is housekeeping only.
  }
}
