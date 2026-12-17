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
/** Content encodings this module can produce. */
export type ContentEncoding = 'br' | 'gzip';
/**
 * Bodies under this size are sent as-is.
 *
 * Brotli's own framing plus the CPU cost outweighs the win on small payloads,
 * and most JSON responses here are a few hundred bytes.
 */
export declare const COMPRESS_MIN_BYTES = 1024;
/** True when a response of this content type is worth compressing. */
export declare function isCompressible(contentType: string): boolean;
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
export declare function negotiateEncoding(acceptEncoding: string | undefined): ContentEncoding | null;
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
export declare function compressBody(key: string, body: Buffer, encoding: ContentEncoding): Promise<Buffer>;
/** Drop every memoised body. Tests use this; production never needs it. */
export declare function resetCompressCache(): void;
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
export declare function etagOf(size: number, mtimeMs: number): string;
/**
 * Whether an `If-None-Match` header already covers this ETag.
 *
 * Handles the `*` wildcard and comma-separated lists, and tolerates the weak
 * `W/` prefix that some proxies add.
 *
 * @param header - raw `If-None-Match` header, if any.
 * @param etag - the ETag this response would carry.
 */
export declare function ifNoneMatchHits(header: string | undefined, etag: string): boolean;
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
export declare function cacheControlFor(urlPath: string): string;
/**
 * True for build output whose name carries a content hash.
 *
 * Matches the `-<8+ base64ish chars>.<ext>` shape Vite produces, so a
 * hand-written `web/assets/logo.png` keeps revalidating instead of being
 * cached forever under a name that never changes.
 *
 * @param urlPath - request path.
 */
export declare function isHashedAssetPath(urlPath: string): boolean;
//# sourceMappingURL=http-cache.d.ts.map