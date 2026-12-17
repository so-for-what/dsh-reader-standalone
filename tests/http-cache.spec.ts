/**
 * HTTP caching and content-encoding helper tests.
 *
 * These helpers exist because the reader is opened from a phone over a reverse
 * SSH tunnel: 2.7 MB of uncompressed bundle and worker is the first impression,
 * and a missing ETag means every later visit pays for it again. The rules that
 * matter are therefore "compress the right things", "never let a stale body out
 * of the memo", and "one wrong ETag comparison either breaks caching or serves
 * a stale document" — all covered here.
 */

import { beforeEach, describe, expect, it } from 'vitest'
import zlib from 'node:zlib'
import {
  COMPRESS_MIN_BYTES,
  cacheControlFor,
  compressBody,
  etagOf,
  ifNoneMatchHits,
  isCompressible,
  isHashedAssetPath,
  negotiateEncoding,
  resetCompressCache,
} from '../src/host/http-cache.ts'

describe('negotiateEncoding', () => {
  it('sends identity when the client says nothing', () => {
    expect(negotiateEncoding(undefined)).toBeNull()
    expect(negotiateEncoding('')).toBeNull()
  })

  it('prefers brotli whenever it is offered', () => {
    expect(negotiateEncoding('gzip, deflate, br')).toBe('br')
    expect(negotiateEncoding('br')).toBe('br')
    // Browsers send the exact token; a loose substring match is deliberate.
    expect(negotiateEncoding('gzip, deflate, br;q=0.9, gzip;q=0.8')).toBe('br')
  })

  it('falls back to gzip, and to identity when neither is offered', () => {
    expect(negotiateEncoding('gzip, deflate')).toBe('gzip')
    expect(negotiateEncoding('identity')).toBeNull()
    expect(negotiateEncoding('deflate')).toBeNull()
  })

  it('is case-insensitive', () => {
    expect(negotiateEncoding('GZIP, BR')).toBe('br')
  })
})

describe('isCompressible', () => {
  it('compresses text and structured text', () => {
    for (const type of [
      'text/html; charset=utf-8',
      'text/javascript; charset=utf-8',
      'text/css; charset=utf-8',
      'application/json; charset=utf-8',
      'application/javascript',
      'image/svg+xml',
    ]) {
      expect(isCompressible(type), type).toBe(true)
    }
  })

  it('leaves already-compressed payloads alone', () => {
    // Re-compressing these burns CPU for ~0% and can grow the body.
    for (const type of ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'font/woff2', 'application/octet-stream']) {
      expect(isCompressible(type), type).toBe(false)
    }
  })
})

describe('etagOf', () => {
  it('changes whenever the file does', () => {
    expect(etagOf(100, 1000)).not.toBe(etagOf(101, 1000))
    expect(etagOf(100, 1000)).not.toBe(etagOf(100, 1001))
  })

  it('is stable for the same stat, and quoted', () => {
    expect(etagOf(100, 1000)).toBe(etagOf(100, 1000))
    expect(etagOf(100, 1000)).toMatch(/^".+"$/)
  })
})

describe('ifNoneMatchHits', () => {
  const etag = etagOf(1234, 1_700_000_000_000)

  it('misses when the header is absent', () => {
    expect(ifNoneMatchHits(undefined, etag)).toBe(false)
  })

  it('hits on an exact match', () => {
    expect(ifNoneMatchHits(etag, etag)).toBe(true)
  })

  it('hits on the wildcard', () => {
    expect(ifNoneMatchHits('*', etag)).toBe(true)
  })

  it('hits inside a comma-separated list, tolerating whitespace', () => {
    expect(ifNoneMatchHits(`"other", ${etag}`, etag)).toBe(true)
    expect(ifNoneMatchHits(`  "other" ,  ${etag}  `, etag)).toBe(true)
  })

  it('tolerates a weak prefix added by a proxy', () => {
    expect(ifNoneMatchHits(`W/${etag}`, etag)).toBe(true)
  })

  it('misses on a different tag — a stale 304 would serve stale bytes', () => {
    expect(ifNoneMatchHits('"deadbeef-1"', etag)).toBe(false)
  })
})

describe('cacheControlFor / isHashedAssetPath', () => {
  it('caches Vite content-hashed assets immutably', () => {
    expect(isHashedAssetPath('/assets/index-DUKHhPpN.js')).toBe(true)
    expect(cacheControlFor('/assets/index-DUKHhPpN.js')).toBe('public, max-age=31536000, immutable')
    expect(cacheControlFor('/assets/index-DWbu8K3O.css')).toBe('public, max-age=31536000, immutable')
  })

  it('revalidates the entry document, which points at the new hashes', () => {
    expect(cacheControlFor('/')).toBe('no-cache')
    expect(cacheControlFor('/index.html')).toBe('no-cache')
  })

  it('does not treat an unhashed asset as immutable', () => {
    // A hand-placed logo under the same directory keeps its name forever, so
    // caching it for a year would pin a stale image.
    expect(isHashedAssetPath('/assets/logo.png')).toBe(false)
    expect(cacheControlFor('/assets/logo.png')).toBe('no-cache')
    expect(isHashedAssetPath('/assets/short-abc.js')).toBe(false)
  })
})

describe('compressBody', () => {
  beforeEach(() => {
    resetCompressCache()
  })

  it('produces a body that decompresses to the original', async () => {
    const source = Buffer.from('const x = 1\n'.repeat(500))
    const brotli = await compressBody('a\0br', source, 'br')
    const gzipped = await compressBody('a\0gzip', source, 'gzip')
    expect(zlib.brotliDecompressSync(brotli).toString()).toBe(source.toString())
    expect(zlib.gunzipSync(gzipped).toString()).toBe(source.toString())
  })

  it('actually shrinks repetitive JavaScript well past the threshold', async () => {
    const source = Buffer.from('export function readerHelper(){ return 42 }\n'.repeat(400))
    const packed = await compressBody('b\0br', source, 'br')
    expect(source.byteLength).toBeGreaterThan(COMPRESS_MIN_BYTES)
    expect(packed.byteLength).toBeLessThan(source.byteLength / 4)
  })

  it('memoises per key so a rebuild under the same key cannot leak', async () => {
    const first = await compressBody('same\0br', Buffer.from('x'.repeat(2048)), 'br')
    const second = await compressBody('same\0br', Buffer.from('different content'.repeat(200)), 'br')
    // Same key returns the memoised body (callers key on path+mtime+encoding).
    expect(second).toBe(first)
    const fresh = await compressBody('other\0br', Buffer.from('different content'.repeat(200)), 'br')
    expect(fresh).not.toBe(first)
    expect(zlib.brotliDecompressSync(fresh).toString()).toBe('different content'.repeat(200))
  })
})
