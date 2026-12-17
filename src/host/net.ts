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

/** Error codes that mean "the connection never got anywhere". */
const NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPROTO', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
])

/** First proxy URL configured in the environment ('' when none). */
export function proxyUrlOf(env: NodeJS.ProcessEnv = process.env): string {
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = env[name]
    if (value !== undefined && value.trim() !== '') return value.trim()
  }
  return ''
}

/** Whether the env-proxy switch Node needs to actually use `proxyUrlOf` is on. */
export function envProxyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.NODE_USE_ENV_PROXY
  return flag !== undefined && flag !== '' && flag !== '0' && flag !== 'false'
}

/** Whether an error looks like "the request never completed on the network". */
function isNetworkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name !== 'TypeError' && error.name !== 'AbortError' && error.name !== 'TimeoutError') return false
  const cause = (error as { cause?: unknown }).cause
  if (cause !== undefined && cause !== null && typeof cause === 'object') {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && NETWORK_CODES.has(code)) return true
  }
  // `AbortSignal.timeout()` surfaces as TimeoutError with an "...aborted due to
  // timeout" message; a plain user cancel (AbortError, "operation was aborted")
  // deliberately does not qualify.
  return /fetch failed|network|socket|connect|timeout|timed out/i.test(error.message)
}

/**
 * Describe a failed outbound request: the raw message plus, when the failure
 * looks like a blocked connection, what to check on this machine.
 */
export function describeFetchError(error: unknown, url: string, env: NodeJS.ProcessEnv = process.env): string {
  const message = error instanceof Error ? error.message : String(error)
  const target = `（目标 ${url}）`
  if (!isNetworkFailure(error)) return `${message}${target}`
  const proxy = proxyUrlOf(env)
  if (proxy !== '' && envProxyEnabled(env)) {
    return `${message}${target}：已配置代理 ${proxy}，请确认代理客户端正在运行且端口一致（或改用其 TUN 模式）。`
  }
  if (proxy !== '') {
    return `${message}${target}：检测到代理 ${proxy}，但 Node 需要 NODE_USE_ENV_PROXY=1 才会使用它。`
  }
  return `${message}${target}：Node 不走 Windows 系统代理。如需经代理联网，请设置 NODE_USE_ENV_PROXY=1 与 HTTPS_PROXY（并让 NO_PROXY 含 localhost,127.0.0.1），或改用代理客户端的 TUN 模式。`
}
