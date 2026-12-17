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

import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import net from 'node:net'
import type { ReaderRouteHandler } from '../host/routes.ts'

/** How long a successful reachability probe is trusted before re-probing. */
const PROBE_TTL_MS = 5_000

/** How long a probe waits for a connection before declaring the upstream down. */
const PROBE_TIMEOUT_MS = 400

/** How the dsh host should reach the standalone reader. */
export interface UpstreamOptions {
  /** Base URL of the standalone reader, e.g. `http://127.0.0.1:3847`. */
  url: string
  /** Handler used while the upstream refuses connections. */
  fallback: ReaderRouteHandler
  /** Probe cache lifetime in ms (tests inject a smaller value). */
  probeTtlMs?: number
}

/** Can a TCP connection be opened to this target within the timeout? */
function canConnect(target: URL, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const port = target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port)
    const socket = net.connect({ host: target.hostname, port })
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/**
 * Forward one request. Resolves true once the response is owned here (including
 * a mid-flight failure that already wrote headers), false when the upstream
 * could not be reached at all and the caller may still fall back.
 */
function forward(req: IncomingMessage, res: ServerResponse, target: URL): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const settle = (owned: boolean): void => {
      if (settled) return
      settled = true
      resolve(owned)
    }
    const upstream = send(
      new URL(req.url ?? '/', target),
      // Host is forwarded verbatim — see the module comment.
      { method: req.method, headers: req.headers },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        // pipe keeps SSE streaming (no buffering) and handles binary bodies.
        upstreamRes.pipe(res)
        upstreamRes.on('end', () => settle(true))
        upstreamRes.on('error', () => { res.end(); settle(true) })
      },
    )
    upstream.on('error', () => {
      if (res.headersSent) {
        res.end()
        settle(true)
        return
      }
      settle(false)
    })
    req.pipe(upstream)
  })
}

/**
 * Build the handler dsh registers on its webserver.
 * @param options - upstream URL, in-process fallback, optional probe TTL.
 * @returns the handler.
 */
export function createUpstreamHandler(options: UpstreamOptions): ReaderRouteHandler {
  const target = new URL(options.url)
  const ttl = options.probeTtlMs ?? PROBE_TTL_MS
  let upUntil = 0

  const isUp = async (): Promise<boolean> => {
    if (Date.now() < upUntil) return true
    const ok = await canConnect(target, PROBE_TIMEOUT_MS)
    upUntil = ok ? Date.now() + ttl : 0
    return ok
  }

  return async (req, res) => {
    if (await isUp()) {
      if (await forward(req, res, target)) return
      // Refused between probe and forward: drop the cached "up" and fall back.
      upUntil = 0
    }
    await options.fallback(req, res)
  }
}
