/**
 * Upstream proxy tests.
 *
 * These run two real HTTP servers rather than mocks, because the whole point of
 * this module is byte-level behaviour: which headers reach the upstream, whether
 * a streamed response stays streamed (an SSE answer must not be buffered), and
 * what happens when the upstream's port refuses connections.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createUpstreamHandler } from '../src/adapter-dsh/upstream.ts'
import type { ReaderRouteHandler } from '../src/host/routes.ts'

/** A running throwaway server. */
interface Harness {
  url: string
  close: () => Promise<void>
}

/** Start a throwaway loopback server on an ephemeral port. */
async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Harness> {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      // fetch keeps connections alive; without this, close() waits them out.
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => resolve()) })
    },
  }
}

/** A loopback port nothing listens on (bound, then released) — connections refuse. */
async function deadPort(): Promise<number> {
  const probe = await listen(() => { /* nothing */ })
  const port = Number(new URL(probe.url).port)
  await probe.close()
  return port
}

/** A fallback handler that answers with a recognisable marker. */
const markerFallback: ReaderRouteHandler = async (_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ from: 'fallback' }))
}

const running: Harness[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map(async (harness) => { await harness.close() }))
})

describe('createUpstreamHandler', () => {
  it('forwards method, path and query to the upstream', async () => {
    const upstream = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ method: req.method, url: req.url }))
    })
    running.push(upstream)
    const front = await listen(createUpstreamHandler({ url: upstream.url, fallback: markerFallback }))
    running.push(front)

    const body = await (await fetch(`${front.url}/dsh-reader/roots?x=1`)).json() as Record<string, unknown>
    expect(body).toEqual({ method: 'GET', url: '/dsh-reader/roots?x=1' })
  })

  it('forwards the request body to the upstream', async () => {
    let seen = ''
    const upstream = await listen((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        seen = Buffer.concat(chunks).toString('utf8')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    running.push(upstream)
    const front = await listen(createUpstreamHandler({ url: upstream.url, fallback: markerFallback }))
    running.push(front)

    await fetch(`${front.url}/dsh-reader/annotate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: '/x', pdf: 'a.pdf' }),
    })
    expect(seen).toBe('{"cwd":"/x","pdf":"a.pdf"}')
  })

  it('forwards the Host header verbatim', async () => {
    let seenHost = ''
    const upstream = await listen((req, res) => {
      seenHost = String(req.headers.host ?? '')
      res.writeHead(200)
      res.end('ok')
    })
    running.push(upstream)
    const front = await listen(createUpstreamHandler({ url: upstream.url, fallback: markerFallback }))
    running.push(front)

    await fetch(`${front.url}/dsh-reader/roots`)
    // Rewriting Host to the upstream's own would make the reader's loopback
    // fence read Origin != Host and answer 403 on every call.
    expect(seenHost).toBe(new URL(front.url).host)
  })

  it('falls back to the in-process handler when the upstream refuses', async () => {
    const port = await deadPort()
    const front = await listen(createUpstreamHandler({
      url: `http://127.0.0.1:${port}`,
      fallback: markerFallback,
      probeTtlMs: 0,
    }))
    running.push(front)

    expect(await (await fetch(`${front.url}/dsh-reader/roots`)).json()).toEqual({ from: 'fallback' })
  })

  it('recovers to the upstream after a fallback', async () => {
    const port = await deadPort()
    const front = await listen(createUpstreamHandler({
      url: `http://127.0.0.1:${port}`,
      fallback: markerFallback,
      probeTtlMs: 0,
    }))
    running.push(front)
    expect(await (await fetch(`${front.url}/dsh-reader/roots`)).json()).toEqual({ from: 'fallback' })

    // Bring an upstream up on that same port; the next request must use it.
    const revived = createServer((_req, res) => { res.writeHead(200); res.end('upstream') })
    await new Promise<void>((resolve, reject) => {
      revived.once('error', reject)
      revived.listen(port, '127.0.0.1', () => resolve())
    })
    running.push({
      url: `http://127.0.0.1:${port}`,
      close: async () => { await new Promise<void>((resolve) => { revived.close(() => resolve()) }) },
    })

    expect(await (await fetch(`${front.url}/dsh-reader/roots`)).text()).toBe('upstream')
  })

  it('keeps a streamed response streamed (SSE must not be buffered)', async () => {
    const upstream = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: delta\ndata: {"text":"first"}\n\n')
      // The tail arrives well after the head; a buffering proxy would hold the
      // first frame until this fires.
      setTimeout(() => { res.write('event: done\ndata: {}\n\n'); res.end() }, 250)
    })
    running.push(upstream)
    const front = await listen(createUpstreamHandler({ url: upstream.url, fallback: markerFallback }))
    running.push(front)

    const response = await fetch(`${front.url}/dsh-reader/ask`)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body?.getReader()
    if (reader === undefined || reader === null) throw new Error('no body')
    const decoder = new TextDecoder()
    const started = Date.now()
    const first = await reader.read()
    const elapsed = Date.now() - started
    expect(decoder.decode(first.value)).toContain('event: delta')
    // It must have arrived before the upstream's delayed tail.
    expect(elapsed).toBeLessThan(200)
    await reader.cancel()
  })
})
