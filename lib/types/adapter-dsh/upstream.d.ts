/**
 * Upstream proxying for the dsh host: forward `/dsh-reader/*` to the standalone
 * server, falling back to the in-process handler only when it is unreachable.
 *
 * **Why proxy at all.** The reader's state (PDFs, progress, glossary, chat
 * threads, job registries) must have exactly one writer. Mounting a second full
 * copy of the services inside dsh — the plain in-process arrangement — means two
 * processes can write the same files, and means a "find papers" run dies with a
 * dsh restart. Proxying makes the standalone server the single owner, and dsh a
 * pure view over it, which is the whole point of the split.
 *
 * **Why keep a fallback.** A reader that stops working because a helper service
 * is down is worse than one that briefly owns its own state. The fallback
 * engages only when the upstream *refuses the connection*, so at that moment it
 * is the only writer — there is no split brain in either mode.
 *
 * **Header discipline.** The Host header is forwarded verbatim, never rewritten
 * to the upstream's. The reader's loopback fence requires the request's Origin
 * to match its Host (`isLoopbackRequest` in host/routes.ts), and a browser
 * talking to the dsh GUI sends `Origin: <dsh origin>`: rewriting Host to
 * `127.0.0.1:3847` would make every call look cross-origin and earn a 403. The
 * socket is loopback either way, so the fence still holds.
 *
 * @module dsh-reader/adapter-dsh/upstream
 */
import type { ReaderRouteHandler } from '../host/routes.ts';
/** How the dsh host should reach the standalone reader. */
export interface UpstreamOptions {
    /** Base URL of the standalone reader, e.g. `http://127.0.0.1:3847`. */
    url: string;
    /** Handler used while the upstream refuses connections. */
    fallback: ReaderRouteHandler;
    /** Probe cache lifetime in ms (tests inject a smaller value). */
    probeTtlMs?: number;
}
/**
 * Build the handler dsh registers on its webserver.
 * @param options - upstream URL, in-process fallback, optional probe TTL.
 * @returns the handler.
 */
export declare function createUpstreamHandler(options: UpstreamOptions): ReaderRouteHandler;
//# sourceMappingURL=upstream.d.ts.map