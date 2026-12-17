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
/**
 * Read a cached value when it still matches the PDF's current fingerprint.
 * @param cwd - canonical workspace path.
 * @param pdf - library-relative PDF path.
 * @param mtimeMs - current mtime of the file on disk.
 * @param size - current byte size of the file on disk.
 * @returns the cached value, or undefined on any miss or mismatch.
 */
export declare function readPdfTextCache<T>(cwd: string, pdf: string, mtimeMs: number, size: number): Promise<T | undefined>;
/**
 * Persist a value for the given fingerprint. Best-effort: write failures are
 * swallowed so a read-only or full disk cannot break extraction.
 * @param cwd - canonical workspace path.
 * @param pdf - library-relative PDF path.
 * @param mtimeMs - mtime the value was derived from.
 * @param size - size the value was derived from.
 * @param value - JSON-serializable extraction result.
 */
export declare function writePdfTextCache<T>(cwd: string, pdf: string, mtimeMs: number, size: number, value: T): Promise<void>;
/**
 * Drop cache entries beyond {@link MAX_ENTRIES}, oldest first.
 *
 * Called opportunistically after a write; the cap only matters for a library
 * that has been re-downloaded thousands of times.
 */
export declare function trimPdfTextCache(): Promise<void>;
//# sourceMappingURL=pdf-text-cache.d.ts.map