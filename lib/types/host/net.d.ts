/**
 * Outbound-network diagnostics shared by the host services that fetch from the
 * public internet (arXiv PDFs, the arXiv API). Nothing here routes traffic —
 * it only turns a low-level fetch failure into something a user can act on.
 *
 * Why this exists: Node's `fetch` ignores the Windows *system* proxy. On a
 * machine whose only route out is a local proxy client (the usual DSH setup),
 * every request therefore dies with a bare `TypeError: fetch failed` — useless,
 * and especially so right after the install was migrated to a new box where the
 * proxy environment was never recreated. Node ≥24 does honour the standard
 * proxy variables when `NODE_USE_ENV_PROXY=1` is set, so that is what the hint
 * points at.
 * @module dsh-reader/host/net
 */
/** First proxy URL configured in the environment ('' when none). */
export declare function proxyUrlOf(env?: NodeJS.ProcessEnv): string;
/** Whether the env-proxy switch Node needs to actually use `proxyUrlOf` is on. */
export declare function envProxyEnabled(env?: NodeJS.ProcessEnv): boolean;
/**
 * Describe a failed outbound request: the raw message plus, when the failure
 * looks like a blocked connection, what to check on this machine.
 */
export declare function describeFetchError(error: unknown, url: string, env?: NodeJS.ProcessEnv): string;
//# sourceMappingURL=net.d.ts.map