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
import type { IncomingMessage, ServerResponse } from 'node:http';
/** Content type for one file path. */
export declare function contentTypeOf(file: string): string;
/**
 * Resolve one URL path inside the web root.
 * @param root - absolute web root.
 * @param urlPath - the request path (may carry percent escapes).
 * @returns the absolute file path, or null when the request escapes the root.
 */
export declare function resolveWebPath(root: string, urlPath: string): string | null;
/**
 * Serve one asset, falling back to the SPA entry so client-side state in the URL
 * survives a reload.
 * @param root - absolute web root.
 * @param urlPath - the request path.
 * @param req - request, read for revalidation and encoding headers.
 * @param res - response to write.
 */
export declare function serveWebAsset(root: string, urlPath: string, req: IncomingMessage, res: ServerResponse): Promise<void>;
//# sourceMappingURL=static-files.d.ts.map