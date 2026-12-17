/**
 * HTTP caching and content-encoding helpers, shared by every reader surface.
 *
 * Why this module exists: the reader is most often reached from a phone over a
 * reverse SSH tunnel through vlab, so every byte that crosses the link is
 * latency the reader feels, and every full re-download is latency paid again on
 * the next visit. Two things therefore have to be right at the HTTP layer:
 *
 *   1. **Compression.** The Vite bundle is ~1.4 MB of JavaScript and ships
 *      mostly identifiers and whitespace; brotli takes that down by ~70%.
 *      Without it a cold open pulls megabytes over a metered link.
 *   2. **Revalidation.** A hashed build asset never changes under its own name,
 *      so it can be cached forever; a library PDF does change (annotations are
 *      written back into it), so it must be revalidated — but cheaply, with a
 *      304 rather than another full body.
 *
 * @module dsh-reader/host/http-cache
 */

import { promisify } from 'node:util'
import zlib from 'node:zlib'

const brotliCompress = promisify(zlib.brotliCompress)
const gzipCompress = promisify(zlib.gzip)

/** Content encodings this module can produce. */
export type ContentEncoding = 'br' | 'gzip'

/**
 * Types worth compressing: text and structured text only.
 *
 * Everything else the reader serves (png/jpg/webp/woff2/pdf/zip) is already
 * compressed, so running it through brotli burns CPU for ~0% and can even grow
 * the payload.
 */
const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|xml|manifest)|image\/svg)/

/**
 * Bodies under this size are sent as-is.
 *
 * Brotli's own framing plus the CPU cost outweighs the win on small payloads,
 * and most JSON responses here are a few hundred bytes.
 */
export const COMPRESS_MIN_BYTES = 1024

/** Brotli quality: 5 is the knee of the curve (near-max ratio, sane CPU). */
const BROTLI_QUALITY = 5

/** gzip level: 6 trades a little ratio for noticeably less CPU than 9. */
const GZIP_LEVEL = 6

/** How many compressed bodies to keep. The built UI is a handful of files. */
const COMPRESS_CACHE_MAX = 32

/** Memoised compressed bodies, keyed by caller-supplied identity + encoding. */
const compressed = new Map<string, Buffer>()

/** True when a response of this content type is worth compressing. */
export function isCompressible(contentType: string): boolean {
  return COMPRESSIBLE.test(contentType)
}

/**
 * Pick the best encoding the client says it accepts.
 *
 * `br` wins when offered because it beats gzip by roughly 15-20% on JS. The
 * match is deliberately loose (a plain substring test on the token): every
 * real browser sends the token verbatim, and parsing `q=` weights would buy
 * nothing here — there is no case where a client prefers gzip over brotli.
 *
 * @param acceptEncoding - raw `Accept-Encoding` header, if any.
 * @returns the chosen encoding, or null to send identity.
 */
export function negotiateEncoding(acceptEncoding: string | undefined): ContentEncoding | null {
  if (acceptEncoding === undefined || acceptEncoding === '') return null
  const lower = acceptEncoding.toLowerCase()
  if (lower.includes('br')) return 'br'
  if (lower.includes('gzip')) return 'gzip'
  return null
}

/**
 * Compress one body, reusing the result for repeated requests of the same file.
 *
 * The cache key is the caller's responsibility and must change whenever the
 * bytes change (path + mtime + size is the usual choice); a stale key would
 * serve a stale body forever.
 *
 * @param key - identity of these bytes plus the encoding.
 * @param body - uncompressed payload.
 * @param encoding - encoding to produce.
 * @returns the compressed payload.
 */
export async function compressBody(key: string, body: Buffer, encoding: ContentEncoding): Promise<Buffer> {
  const cached = compressed.get(key)
  if (cached !== undefined) return cached
  const out = encoding === 'br'
    ? await brotliCompress(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } })
    : await gzipCompress(body, { level: GZIP_LEVEL })
  // Plain FIFO eviction: the working set is a fixed set of build assets, so
  // access-order bookkeeping would cost more than it saves.
  if (compressed.size >= COMPRESS_CACHE_MAX) {
    const oldest = compressed.keys().next()
    if (!oldest.done) compressed.delete(oldest.value)
  }
  compressed.set(key, out)
  return out
}

/** Drop every memoised body. Tests use this; production never needs it. */
export function resetCompressCache(): void {
  compressed.clear()
}

/**
 * Strong ETag for a file, derived from the stat the caller already has.
 *
 * Deliberately not a content hash: the reader stats every file it serves
 * anyway (the size is needed for `Content-Length`), so size+mtime costs zero
 * extra I/O. It is strong rather than weak because it changes whenever the
 * bytes do — annotation write-back replaces the file and bumps mtime.
 *
 * @param size - file size in bytes.
 * @param mtimeMs - modification time in milliseconds.
 */
export function etagOf(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`
}

/**
 * Whether an `If-None-Match` header already covers this ETag.
 *
 * Handles the `*` wildcard and comma-separated lists, and tolerates the weak
 * `W/` prefix that some proxies add.
 *
 * @param header - raw `If-None-Match` header, if any.
 * @param etag - the ETag this response would carry.
 */
export function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false
  const trimmed = header.trim()
  if (trimmed === '*') return true
  const bare = (value: string): string => value.trim().replace(/^W\//, '')
  const wanted = bare(etag)
  return trimmed.split(',').some((part) => bare(part) === wanted)
}

/**
 * `Cache-Control` for one served path.
 *
 * Vite emits content-hashed names under `assets/` (`index-DUKHhPpN.js`), so a
 * given URL can never change meaning: those get a year and `immutable`, which
 * is what makes a second visit cost no asset bytes at all. The entry document
 * must stay revalidated, because it is the thing that points at the new hashed
 * names after an upgrade.
 *
 * @param urlPath - request path within the surface being served.
 */
export function cacheControlFor(urlPath: string): string {
  return isHashedAssetPath(urlPath)
    ? 'public, max-age=31536000, immutable'
    : 'no-cache'
}

/**
 * True for build output whose name carries a content hash.
 *
 * Matches the `-<8+ base64ish chars>.<ext>` shape Vite produces, so a
 * hand-written `web/assets/logo.png` keeps revalidating instead of being
 * cached forever under a name that never changes.
 *
 * @param urlPath - request path.
 */
export function isHashedAssetPath(urlPath: string): boolean {
  return /\/assets\/[^/]*-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(urlPath)
}
