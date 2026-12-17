/**
 * Standalone reader server — the reader with no dsh around it.
 *
 * It serves the very same `/dsh-reader/*` surface the dsh plugin does (one
 * handler, one set of services, see `host/services.ts`) on its own port, which
 * is what lets any other harness drive the reader over plain HTTP: list the
 * library, read a PDF's text, annotate it, search it, ask a model about it.
 *
 * Two deliberate defaults:
 *   - it binds loopback only, because the reader can write to your PDFs;
 *   - an empty `roots` list serves nothing, because the gate denies every path
 *     when it has no root to allow. Opening a library is an explicit act.
 *
 * @module dsh-reader/server
 */

import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRootGate } from '../host/gate.ts'
import { OpenAiLlmChannel } from '../host/openai-channel.ts'
import { createReaderServices, type ReaderServices } from '../host/services.ts'
import { defaultConfigPath, loadReaderConfig, ReaderConfigError, type ReaderConfig } from './config.ts'
import { serveWebAsset } from './static-files.ts'

/** API prefix the client half calls; same origin, so nothing configures it. */
const READER_API_PREFIX = '/dsh-reader'

/** Root-list endpoint the standalone UI reads to offer a choice. */
const ROOTS_ROUTE = `${READER_API_PREFIX}/roots`

/** Built UI directory: `web/`, a sibling of the compiled server bundle. */
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web')

/** A running reader server. */
export interface ReaderServer {
  /** The configuration it started with. */
  config: ReaderConfig
  /** Base URL, e.g. `http://127.0.0.1:3847` (the API lives under `/dsh-reader`). */
  url: string
  /** The wired services (job registries are reachable here). */
  services: ReaderServices
  /** Stop listening. */
  close(): Promise<void>
}

/**
 * Start the reader on its own port.
 * @param config - resolved configuration; defaults to loading the config file.
 * @returns the running server (resolve after the port is actually bound).
 */
export async function startReaderServer(config: ReaderConfig = loadReaderConfig()): Promise<ReaderServer> {
  const gate = createRootGate(() => config.roots)
  const services = createReaderServices({
    gate,
    llm: new OpenAiLlmChannel(config.models),
    storageDir: config.storageDir,
  })
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://reader.invalid')
    // The root list is configuration, not library content: the standalone UI
    // needs it to offer a choice, and it exposes nothing the operator did not
    // write into the config file themselves.
    if (url.pathname === ROOTS_ROUTE) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, value: { roots: config.roots } }))
      return
    }
    if (url.pathname === READER_API_PREFIX || url.pathname.startsWith(`${READER_API_PREFIX}/`)) {
      void services.handler(req, res).catch((error: unknown) => {
        // The handler answers its own failures; reaching here means something
        // escaped it. Never leave the socket hanging.
        console.error('[dsh-reader] unhandled request failure', error)
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end()
      })
      return
    }
    // Everything else is the standalone UI (or its assets).
    void serveWebAsset(WEB_DIR, url.pathname, req, res).catch((error: unknown) => {
      console.error('[dsh-reader] static file failure', error)
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end()
    })
  })
  return await new Promise<ReaderServer>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : config.port
      const host = config.host.includes(':') ? `[${config.host}]` : config.host
      resolve({
        config,
        url: `http://${host}:${port}`,
        services,
        close: async () => await new Promise<void>((done, fail) => {
          server.close((error) => { error === undefined ? done() : fail(error) })
        }),
      })
    })
  })
}

/** Human-readable startup lines (also the operator's first troubleshooting stop). */
function describeStartup(server: ReaderServer, configPath: string): string[] {
  const { config } = server
  return [
    `dsh-reader listening on ${server.url} (API base ${server.url}/dsh-reader)`,
    `config:   ${configPath}`,
    `roots:    ${config.roots.length === 0 ? '(none — every request will be denied)' : config.roots.join(', ')}`,
    `storage:  ${config.storageDir}`,
    `models:   ${config.models.length} route(s) across ${new Set(config.models.map((model) => model.provider)).size} provider(s)`,
    config.roots.length === 0
      ? 'Add a root to the config file (a library is <root>/library), then restart.'
      : `Open ${server.url}/ in a browser for the standalone reader UI.`,
  ]
}

/** Run the server when this module is the process entry point. */
async function main(): Promise<void> {
  let config: ReaderConfig
  try {
    config = loadReaderConfig()
  } catch (error) {
    if (error instanceof ReaderConfigError) {
      console.error(`[dsh-reader] ${error.message}`)
      process.exitCode = 1
      return
    }
    throw error
  }
  const server = await startReaderServer(config)
  for (const line of describeStartup(server, defaultConfigPath())) console.log(line)
  const shutdown = (signal: string): void => {
    console.log(`[dsh-reader] ${signal} received, shutting down`)
    void server.close().then(() => process.exit(0), (error: unknown) => {
      console.error('[dsh-reader] shutdown failed', error)
      process.exit(1)
    })
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

const entry = process.argv[1]
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  void main().catch((error: unknown) => {
    console.error('[dsh-reader] failed to start', error)
    process.exit(1)
  })
}
