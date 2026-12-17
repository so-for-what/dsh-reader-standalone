/**
 * Static file serving for the standalone reader UI.
 *
 * The built page (`web/`) is served from the same origin as the API, which is
 * what lets the whole client half keep using relative `/dsh-reader/*` URLs with
 * no configuration. Three rules matter here: a request may never escape the web
 * root, an unknown path falls back to `index.html` (so `?root=...` and any
 * future client-side route survive a reload), and the bytes should cost as
 * little as possible — this UI is routinely opened from a phone over a reverse
 * SSH tunnel, where a 1.4 MB uncompressed bundle is the whole first impression.
 *
 * @module dsh-reader/server/static-files
 */

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  COMPRESS_MIN_BYTES,
  cacheControlFor,
  compressBody,
  etagOf,
  ifNoneMatchHits,
  isCompressible,
  negotiateEncoding,
} from '../host/http-cache.ts'

/** Content types the built UI actually contains. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
}

/** Content type for one file path. */
export function contentTypeOf(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * Resolve one URL path inside the web root.
 * @param root - absolute web root.
 * @param urlPath - the request path (may carry percent escapes).
 * @returns the absolute file path, or null when the request escapes the root.
 */
export function resolveWebPath(root: string, urlPath: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath)
  } catch {
    return null // malformed escape
  }
  const rel = decoded.replace(/^\/+/, '')
  const target = path.resolve(root, rel === '' ? 'index.html' : rel)
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep
  return target.startsWith(rootWithSep) ? target : null
}

/**
 * Send one file, revalidating first and compressing on the way out.
 *
 * The `stat` happens before the read so a revalidation (304) never touches the
 * file contents — which is the common case for a returning reader, whose
 * browser already holds the previous copy of these hashed assets.
 *
 * @param req - request, read for `If-None-Match` / `Accept-Encoding`.
 * @param res - response to write.
 * @param target - absolute file path.
 * @param urlPath - the path this file is being served *as* (decides caching).
 * @returns false when the file is absent or not a regular file.
 */
async function sendFile(req: IncomingMessage, res: ServerResponse, target: string, urlPath: string): Promise<boolean> {
  let info
  try {
    info = await stat(target)
  } catch {
    return false
  }
  if (!info.isFile()) return false

  const contentType = contentTypeOf(target)
  const etag = etagOf(info.size, info.mtimeMs)
  const validators = {
    etag,
    'last-modified': info.mtime.toUTCString(),
    'cache-control': cacheControlFor(urlPath),
    vary: 'accept-encoding',
  }
  if (ifNoneMatchHits(req.headers['if-none-match'], etag)) {
    res.writeHead(304, validators)
    res.end()
    return true
  }

  const body = await readFile(target)
  const encoding = isCompressible(contentType) && body.byteLength >= COMPRESS_MIN_BYTES
    ? negotiateEncoding(req.headers['accept-encoding'])
    : null
  if (encoding === null) {
    res.writeHead(200, { ...validators, 'content-type': contentType, 'content-length': body.byteLength })
    res.end(body)
    return true
  }
  // Keyed by path+mtime so a rebuilt bundle never serves the old brotli body.
  const packed = await compressBody(`${target}\0${info.mtimeMs}\0${encoding}`, body, encoding)
  res.writeHead(200, {
    ...validators,
    'content-type': contentType,
    'content-encoding': encoding,
    'content-length': packed.byteLength,
  })
  res.end(packed)
  return true
}

/**
 * Serve one asset, falling back to the SPA entry so client-side state in the URL
 * survives a reload.
 * @param root - absolute web root.
 * @param urlPath - the request path.
 * @param req - request, read for revalidation and encoding headers.
 * @param res - response to write.
 */
export async function serveWebAsset(root: string, urlPath: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const target = resolveWebPath(root, urlPath)
  if (target === null) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('forbidden\n')
    return
  }
  if (await sendFile(req, res, target, urlPath)) return
  // Missing asset: fall through to the entry document, served under its own
  // path so it revalidates rather than inheriting an asset's long cache.
  if (await sendFile(req, res, path.join(root, 'index.html'), '/index.html')) return
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('reader UI not built yet — run `pnpm build:web`\n')
}
