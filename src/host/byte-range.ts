/**
 * HTTP byte-range parsing for the reader's file route.
 *
 * Why this exists: PDF.js streams a document by asking for byte ranges — first
 * the trailer/xref near the end of the file, then the objects for the pages it
 * is about to draw. Without range support the reader must download the entire
 * file before it can show page 1; for a 30 MB paper on a slow link that is tens
 * of seconds of blank screen. This module is the parsing half of fixing that.
 *
 * Only the single-range form is honoured (`bytes=a-b`, `bytes=a-`, `bytes=-n`).
 * Anything else — multi-range requests included — falls back to sending the
 * whole file, which is always a legal response and keeps the route simple.
 *
 * @module dsh-reader/host/byte-range
 */

/** A satisfiable range: inclusive on both ends. */
export interface ByteRange {
  /** First byte to send. */
  start: number
  /** Last byte to send (inclusive). */
  end: number
}

/**
 * How a request's `Range` header maps onto one file of `size` bytes.
 * - `none` — no usable range: answer 200 with the whole file.
 * - `invalid` — malformed/unsupported header: ignore it, send the whole file.
 * - `unsatisfiable` — well-formed but outside the file: answer 416.
 */
export type RangeVerdict = ByteRange | 'none' | 'invalid' | 'unsatisfiable'

/**
 * Parse a `Range` header against a known file size.
 * @param header - the raw `Range` header, if any.
 * @param size - file size in bytes.
 * @returns the verdict described above.
 */
export function parseByteRange(header: string | undefined, size: number): RangeVerdict {
  if (header === undefined) return 'none'
  const trimmed = header.trim()
  if (trimmed === '') return 'none'
  // Deliberately strict: `bytes=0-1,5-6` (multi-range) does not match and is
  // answered with the whole file rather than a multipart body.
  const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed)
  if (match === null) return 'invalid'
  const rawStart = match[1] ?? ''
  const rawEnd = match[2] ?? ''
  if (rawStart === '' && rawEnd === '') return 'invalid'
  if (!Number.isFinite(size) || size <= 0) return 'unsatisfiable'
  if (rawStart === '') {
    // Suffix form `bytes=-n`: the LAST n bytes.
    const length = Number(rawEnd)
    if (!Number.isFinite(length) || length <= 0) return 'unsatisfiable'
    return { start: Math.max(0, size - length), end: size - 1 }
  }
  const start = Number(rawStart)
  if (!Number.isFinite(start) || start >= size) return 'unsatisfiable'
  if (rawEnd === '') return { start, end: size - 1 }
  const end = Number(rawEnd)
  if (!Number.isFinite(end) || end < start) return 'invalid'
  return { start, end: Math.min(end, size - 1) }
}
