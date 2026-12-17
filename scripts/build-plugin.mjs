#!/usr/bin/env node
/**
 * build-plugin.mjs — regenerate the two bundle artefacts the running DSH web
 * GUI loads from this plugin package, without the upstream monorepo's shared
 * tsdown preset.
 *
 *   node scripts/build-plugin.mjs
 *
 * Produces:
 *   lib/index.js   host half (ESM: node builtins + pdf-lib + dsh-llm external)
 *   lib/client.js  browser half (window.__ModuleLoader__.load({ id, factory }))
 *
 * Type declarations are emitted separately by `tsc -b` (lib/types).
 * @module scripts/build-plugin
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url)) // …/scripts
const root = dirname(here) // plugin package root

function fail(message) {
  process.stderr.write(`[build-plugin] ${message}\n`)
  process.exitCode = 1
  throw new Error(message)
}

// tsdown is hoisted (pnpm workspace symlink) at node_modules/tsdown.
const tsdownPkg = require.resolve('tsdown/package.json', { paths: [root] })
const tsdownCli = join(dirname(tsdownPkg), 'dist', 'run.mjs')
if (!existsSync(tsdownCli)) fail(`tsdown CLI not found at ${tsdownCli}`)

const config = join(root, 'tsdown.build.config.ts')
const genDir = join(root, 'lib-gen')

process.stderr.write(`[build-plugin] tsdown: ${tsdownCli}\n`)
process.stderr.write(`[build-plugin] config: ${config}\n`)

const result = spawnSync(process.execPath, [tsdownCli, '--config', config], {
  cwd: root,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
})
process.stdout.write(result.stdout ?? '')
process.stderr.write(result.stderr ?? '')
if (result.status !== 0) fail(`tsdown exited with status ${result.status}`)

/** Find the single emitted JS chunk under a tsdown outDir (any js extension). */
function emittedJs(outDir) {
  if (!existsSync(outDir)) return null
  const file = readdirSync(outDir).find((name) => /\.(js|mjs|cjs)$/.test(name) && !name.endsWith('.map'))
  return file === undefined ? null : join(outDir, file)
}

const hostSrc = emittedJs(join(genDir, 'host'))
const clientSrc = emittedJs(join(genDir, 'client'))
const serverSrc = emittedJs(join(genDir, 'server'))
const mcpSrc = emittedJs(join(genDir, 'mcp'))
if (hostSrc === null) fail('host bundle was not emitted under lib-gen/host')
if (clientSrc === null) fail('client bundle was not emitted under lib-gen/client')
if (serverSrc === null) fail('server bundle was not emitted under lib-gen/server')
if (mcpSrc === null) fail('mcp bundle was not emitted under lib-gen/mcp')

mkdirSync(join(root, 'lib'), { recursive: true })
copyFileSync(hostSrc, join(root, 'lib', 'index.js'))
copyFileSync(clientSrc, join(root, 'lib', 'client.js'))
copyFileSync(serverSrc, join(root, 'lib', 'server.js'))
copyFileSync(mcpSrc, join(root, 'lib', 'mcp.js'))
rmSync(genDir, { recursive: true, force: true })

// Drop the generated config's leftover experiment entry if present.
for (const stale of ['tmp-entry.ts', 'out-test', 'out-test2', 'out-gen']) {
  rmSync(join(root, stale), { recursive: true, force: true })
}

const hostKb = (await import('node:fs')).statSync(join(root, 'lib', 'index.js')).size
const clientKb = (await import('node:fs')).statSync(join(root, 'lib', 'client.js')).size
const serverKb = (await import('node:fs')).statSync(join(root, 'lib', 'server.js')).size
const mcpKb = (await import('node:fs')).statSync(join(root, 'lib', 'mcp.js')).size
process.stderr.write(`[build-plugin] wrote lib/index.js (${(hostKb / 1024).toFixed(1)} kB), lib/client.js (${(clientKb / 1024 / 1024).toFixed(2)} MB), lib/server.js (${(serverKb / 1024).toFixed(1)} kB), lib/mcp.js (${(mcpKb / 1024).toFixed(1)} kB)\n`)
process.stderr.write('[build-plugin] done\n')
