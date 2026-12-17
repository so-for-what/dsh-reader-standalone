/**
 * Host-side outbound-network diagnostics: a failed fetch must explain what to
 * check on *this* machine. The proxy hint is the one thing that turns a
 * migrated install's bare "fetch failed" into an actionable message, so the
 * three states (proxy ready / proxy configured but unused / no proxy) are all
 * pinned here.
 * @module dsh-reader/tests/net
 */

import { describe, expect, it } from 'vitest'
import { describeFetchError, envProxyEnabled, proxyUrlOf } from '../src/host/net.ts'

/** A Node fetch failure: TypeError('fetch failed') with a coded cause. */
function fetchFailed(code: string): TypeError {
  const error = new TypeError('fetch failed')
  ;(error as { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED'), { code })
  return error
}

describe('proxyUrlOf', () => {
  it('prefers HTTPS_PROXY and accepts lower-case / ALL_PROXY', () => {
    expect(proxyUrlOf({ HTTPS_PROXY: 'http://a:1', HTTP_PROXY: 'http://b:2' })).toBe('http://a:1')
    expect(proxyUrlOf({ https_proxy: 'http://c:3' })).toBe('http://c:3')
    expect(proxyUrlOf({ ALL_PROXY: 'socks5://d:4' })).toBe('socks5://d:4')
  })

  it('is empty when nothing is configured', () => {
    expect(proxyUrlOf({})).toBe('')
    expect(proxyUrlOf({ HTTPS_PROXY: '   ' })).toBe('')
  })
})

describe('envProxyEnabled', () => {
  it('is on for any value except an explicit falsy one', () => {
    expect(envProxyEnabled({ NODE_USE_ENV_PROXY: '1' })).toBe(true)
    expect(envProxyEnabled({ NODE_USE_ENV_PROXY: '0' })).toBe(false)
    expect(envProxyEnabled({ NODE_USE_ENV_PROXY: 'false' })).toBe(false)
    expect(envProxyEnabled({})).toBe(false)
  })
})

describe('describeFetchError', () => {
  it('names the target and the proxy for a blocked connection', () => {
    const message = describeFetchError(fetchFailed('ECONNREFUSED'), 'https://arxiv.org/pdf/2409.11047', {
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
    })
    expect(message).toContain('fetch failed')
    expect(message).toContain('https://arxiv.org/pdf/2409.11047')
    expect(message).toContain('http://127.0.0.1:7890')
    expect(message).toContain('代理客户端')
  })

  it('explains that a configured proxy is unused without the Node switch', () => {
    const message = describeFetchError(fetchFailed('ECONNREFUSED'), 'https://arxiv.org/', {
      HTTPS_PROXY: 'http://127.0.0.1:7890',
    })
    expect(message).toContain('NODE_USE_ENV_PROXY=1')
  })

  it('points at the env-proxy switch when nothing is configured', () => {
    const message = describeFetchError(fetchFailed('ENOTFOUND'), 'https://arxiv.org/', {})
    expect(message).toContain('NODE_USE_ENV_PROXY=1')
    expect(message).toContain('HTTPS_PROXY')
    expect(message).toContain('NO_PROXY')
  })

  it('does not add machine advice to ordinary errors', () => {
    const message = describeFetchError(new Error('HTTP 404'), 'https://example.org/x', {})
    expect(message).toBe('HTTP 404（目标 https://example.org/x）')
    expect(message).not.toContain('NODE_USE_ENV_PROXY')
  })

  it('passes through non-Error throws', () => {
    expect(describeFetchError('boom', 'https://example.org/', {})).toContain('boom')
  })

  it('recognises a timeout-shaped failure', () => {
    const timeout = new Error('The operation was aborted due to timeout')
    timeout.name = 'TimeoutError'
    expect(describeFetchError(timeout, 'https://arxiv.org/', {})).toContain('NODE_USE_ENV_PROXY')
  })

  it('treats a user cancel as an ordinary error, not a network fault', () => {
    const aborted = new Error('This operation was aborted')
    aborted.name = 'AbortError'
    expect(describeFetchError(aborted, 'https://arxiv.org/', {})).not.toContain('NODE_USE_ENV_PROXY')
  })

  it('never depends on the ambient environment of the test runner', () => {
    // Every case above injects its env; this pins that no default sneaks back.
    const before = { proxy: process.env.HTTPS_PROXY, flag: process.env.NODE_USE_ENV_PROXY }
    process.env.HTTPS_PROXY = 'http://ambient:1'
    process.env.NODE_USE_ENV_PROXY = '1'
    try {
      expect(describeFetchError(fetchFailed('ECONNREFUSED'), 'https://arxiv.org/', {})).not.toContain('ambient')
    } finally {
      if (before.proxy === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = before.proxy
      if (before.flag === undefined) delete process.env.NODE_USE_ENV_PROXY
      else process.env.NODE_USE_ENV_PROXY = before.flag
    }
  })
})
