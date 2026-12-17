/**
 * dsh adapter for the reader's HTTP surface: registers a `/dsh-reader/*` handler
 * on the running shell's shared webserver.
 *
 * Serving it there (rather than on a reader-owned port) is what keeps every
 * route same-origin with the GUI, so the browser half can keep calling them by
 * relative path.
 *
 * The handler mounted is normally a **proxy to the standalone server**, so dsh
 * is a pure view over the one owner of the reader's state; the in-process
 * handler answers only while that server is unreachable. See `upstream.ts` for
 * why, and for the Host-header rule that keeps the loopback fence happy.
 *
 * @module dsh-reader/adapter-dsh/routes
 */
import { createUpstreamHandler } from "./upstream.js";
/** Path prefix the dsh adapter serves the reader under. */
export const READER_ROUTE_PREFIX = '/dsh-reader';
/** Where the standalone reader listens unless told otherwise. */
export const DEFAULT_UPSTREAM_URL = 'http://127.0.0.1:3847';
/**
 * Resolve the upstream from the environment.
 * @returns the configured URL, the default, or undefined when proxying is off.
 */
export function readerUpstreamFromEnv() {
    const value = process.env.DSH_READER_URL;
    if (value === undefined)
        return DEFAULT_UPSTREAM_URL;
    const trimmed = value.trim();
    if (trimmed === '' || trimmed === 'off' || trimmed === 'none' || trimmed === 'false')
        return undefined;
    return trimmed;
}
/**
 * Register the reader on the running profile's webserver.
 * @param ctx - context carrying the `webServer` service.
 * @param options - handler, optional upstream, optional path prefix.
 * @returns the disposer removing the route.
 */
export function registerReaderRoutes(ctx, options) {
    const path = options.path ?? READER_ROUTE_PREFIX;
    const handler = options.upstream === undefined
        ? options.handler
        : createUpstreamHandler({ url: options.upstream, fallback: options.handler });
    const disposer = ctx.webServer.register({ kind: 'prefix', path, handler });
    return () => { disposer(); };
}
