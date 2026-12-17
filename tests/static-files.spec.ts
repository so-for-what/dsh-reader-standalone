/**
 * Standalone-UI static serving tests.
 *
 * `serveWebAsset` is the first thing a remote reader touches, and the three
 * behaviours asserted here are the ones that decide whether that touch is cheap:
 * hashed assets are cached for a year, the entry document always revalidates,
 * and text is brotli'd on the way out. The 304 path matters most — without it a
 * returning phone re-downloads the 1.4 MB bundle on every visit.
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { contentTypeOf, resolveWebPath, serveWebAsset } from '../src/server/static-files.ts'
import { resetCompressCache } from '../src/host/http-cache.ts'

/** Request stand-in: only `headers` is read by the static layer. */
function mockReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

/** Response stand-in that records what was written. */
function mockRes(): { res: ServerResponse; status: () => number; headers: () => Record<string, string>; body: () => Buffer } {
  let status = 0
  let headers: Record<string, string> = {}
  let body = Buffer.alloc(0)
  const res = {
    headersSent: false,
    writeHead(code: number, extra?: Record<string, string>) {
      status = code
      headers = { ...(extra ?? {}) }
      return res
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      return res
    },
  } as unknown as ServerResponse
  return { res, status: () => status, headers: () => headers, body: () => body }
}

/** A bundle big enough that compression is worth it. */
const BIG_JS = 'export function helper(){ return "reader" }\n'.repeat(400)
const SMALL_JS = 'export const x=1\n'

describe('serveWebAsset', () => {
  let root = ''

  beforeEach(async () => {
    resetCompressCache()
    root = await mkdtemp(path.join(tmpdir(), 'reader-web-'))
    await mkdir(path.join(root, 'assets'), { recursive: true })
    await writeFile(path.join(root, 'index.html'), '<!doctype html><title>dsh-reader</title>')
    await writeFile(path.join(root, 'assets', 'index-DUKHhPpN.js'), BIG_JS)
    await writeFile(path.join(root, 'assets', 'tiny-ABCDEFGH.js'), SMALL_JS)
    await writeFile(path.join(root, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('brotli-compresses a hashed bundle and marks it immutable', async () => {
    const { res, status, headers, body } = mockRes()
    await serveWebAsset(root, '/assets/index-DUKHhPpN.js', mockReq({ 'accept-encoding': 'gzip, deflate, br' }), res)
    expect(status()).toBe(200)
    expect(headers()['content-encoding']).toBe('br')
    expect(headers()['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(headers().vary).toBe('accept-encoding')
    expect(zlib.brotliDecompressSync(body()).toString()).toBe(BIG_JS)
    expect(body().byteLength).toBeLessThan(Buffer.byteLength(BIG_JS) / 2)
  })

  it('sends identity when the client cannot decompress', async () => {
    const { res, headers, body } = mockRes()
    await serveWebAsset(root, '/assets/index-DUKHhPpN.js', mockReq(), res)
    expect(headers()['content-encoding']).toBeUndefined()
    expect(body().toString()).toBe(BIG_JS)
  })

  it('answers a matching If-None-Match with 304 and no body', async () => {
    const first = mockRes()
    await serveWebAsset(root, '/assets/index-DUKHhPpN.js', mockReq({ 'accept-encoding': 'br' }), first.res)
    const etag = first.headers().etag
    expect(etag).toBeTruthy()

    const second = mockRes()
    await serveWebAsset(root, '/assets/index-DUKHhPpN.js', mockReq({ 'accept-encoding': 'br', 'if-none-match': etag }), second.res)
    expect(second.status()).toBe(304)
    expect(second.body().byteLength).toBe(0)
    expect(second.headers().etag).toBe(etag)
  })

  it('refuses to serve content changed under a stale ETag', async () => {
    const first = mockRes()
    await serveWebAsset(root, '/assets/index-DUKHhPpN.js', mockReq(), first.res)
    const etag = first.headers().etag
    // An annotation write-back (or a rebuild) replaces the file.
    await writeFile(path.join(root, 'assets', 'index-DUKHhPpN.js'), `${BIG_JS}\n// changed\n`)

    const second = mockRes()
    await serveWebAsset(root, '/assets/index-DUKHhPpN.js', mockReq({ 'if-none-match': etag }), second.res)
    expect(second.status()).toBe(200)
    expect(second.body().toString()).toContain('// changed')
  })

  it('keeps the entry document revalidating instead of caching it', async () => {
    const { res, status, headers } = mockRes()
    await serveWebAsset(root, '/', mockReq({ 'accept-encoding': 'br' }), res)
    expect(status()).toBe(200)
    expect(headers()['cache-control']).toBe('no-cache')
    expect(headers()['content-encoding']).toBeUndefined() // below the compress threshold
  })

  it('falls back to the entry document for unknown client-side routes', async () => {
    const { res, status, body } = mockRes()
    await serveWebAsset(root, '/some/spa/route', mockReq(), res)
    expect(status()).toBe(200)
    expect(body().toString()).toContain('dsh-reader')
  })

  it('does not compress payloads below the threshold', async () => {
    const { res, headers, body } = mockRes()
    await serveWebAsset(root, '/assets/tiny-ABCDEFGH.js', mockReq({ 'accept-encoding': 'br' }), res)
    expect(headers()['content-encoding']).toBeUndefined()
    expect(body().toString()).toBe(SMALL_JS)
  })

  it('never compresses an already-compressed format', async () => {
    const { res, headers } = mockRes()
    await serveWebAsset(root, '/assets/logo.png', mockReq({ 'accept-encoding': 'br' }), res)
    expect(headers()['content-encoding']).toBeUndefined()
    expect(headers()['content-type']).toBe('image/png')
  })

  it('rejects a request that escapes the web root', async () => {
    const { res, status } = mockRes()
    await serveWebAsset(root, '/../../etc/passwd', mockReq(), res)
    expect(status()).toBe(403)
  })

  it('reports a missing build instead of pretending to serve it', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'reader-empty-'))
    try {
      const { res, status, body } = mockRes()
      await serveWebAsset(empty, '/', mockReq(), res)
      expect(status()).toBe(404)
      expect(body().toString()).toContain('pnpm build:web')
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  })
})

describe('resolveWebPath', () => {
  it('maps the root to index.html', () => {
    expect(resolveWebPath('/srv/web', '/')).toBe('/srv/web/index.html')
  })

  it('decodes percent escapes but still refuses to escape', () => {
    expect(resolveWebPath('/srv/web', '/assets/a%20b.js')).toBe('/srv/web/assets/a b.js')
    expect(resolveWebPath('/srv/web', '/%2e%2e/secret')).toBeNull()
  })

  it('rejects malformed escapes', () => {
    expect(resolveWebPath('/srv/web', '/%ZZ')).toBeNull()
  })
})

describe('contentTypeOf', () => {
  it('knows the types the bundle actually contains', () => {
    expect(contentTypeOf('/x/index.html')).toContain('text/html')
    expect(contentTypeOf('/x/a.js')).toContain('text/javascript')
    expect(contentTypeOf('/x/a.css')).toContain('text/css')
    expect(contentTypeOf('/x/a.woff2')).toBe('font/woff2')
  })

  it('falls back to octet-stream for anything unknown', () => {
    expect(contentTypeOf('/x/a.bin')).toBe('application/octet-stream')
  })
})
