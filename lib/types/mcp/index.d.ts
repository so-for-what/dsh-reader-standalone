/**
 * MCP server for the reader — how any harness drives it.
 *
 * The HTTP API is complete but low-level (53 routes, envelopes, SSE frames).
 * This is the semantic layer: a dozen tools named after what a caller actually
 * wants to do — list a library, read a paper's text, find a passage, annotate a
 * page, ask a question about a PDF — spoken over MCP's stdio transport, which
 * every agent host already knows how to spawn.
 *
 * It is a *client* of the standalone server, not a second implementation: point
 * it at a running `dsh-reader` (DSH_READER_URL, default http://127.0.0.1:3847)
 * and every tool becomes an HTTP call. That keeps one data owner — the server —
 * so a harness, the browser UI and the dsh plugin all see the same library and
 * the same state.
 *
 * @module dsh-reader/mcp
 */
export {};
//# sourceMappingURL=index.d.ts.map