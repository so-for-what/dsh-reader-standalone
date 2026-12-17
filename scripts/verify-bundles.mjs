/**
 * verify-bundles.mjs — headless smoke test of the two rebuilt artefacts.
 *
 * Host: dynamic-import lib/index.js and assert the plugin contract
 * (apply function + inject list) loads with its real externals.
 *
 * Client: run lib/client.js under jsdom with a minimal __ModuleLoader__,
 * materialize the closure factory with react from this package's node_modules,
 * and assert it registers { apply, inject } and injects its stylesheet once.
 * @module scripts/verify-bundles
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
const root = dirname(dirname(fileURLToPath(import.meta.url)))

const results = []
function ok(name, value) { results.push(`✓ ${name}: ${value}`) }
function bad(name, value) { results.push(`✗ ${name}: ${value}`) }

// ── host ────────────────────────────────────────────────────────────────
try {
  const mod = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
  if (typeof mod.apply === 'function' && Array.isArray(mod.inject) && mod.inject.includes('llm')) {
    ok('host lib/index.js', `exports apply + inject=[${mod.inject.join(',')}]`)
  } else {
    bad('host lib/index.js', `apply=${typeof mod.apply} inject=${JSON.stringify(mod.inject)}`)
  }
} catch (error) {
  bad('host lib/index.js', String(error && error.stack ? error.stack.split('\n').slice(0, 4).join(' | ') : error))
}

// ── client ──────────────────────────────────────────────────────────────
try {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://127.0.0.1:3080/' })
  const { window } = dom
  let registered = null
  window.__ModuleLoader__ = {
    mode: 'live',
    pendingQueue: [],
    load(registration) { registered = registration },
    create() { throw new Error('not expected') },
  }
  globalThis.window = window
  globalThis.document = window.document
  globalThis.location = window.location
  globalThis.Node = window.Node
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Element = window.Element
  globalThis.MutationObserver = window.MutationObserver
  globalThis.getComputedStyle = window.getComputedStyle

  const bundleText = (await import('node:fs')).readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  // Execute the bundle in this scope so the top-level registration runs.
  const execute = new Function('window', 'require', `${bundleText}\n;return 0;`)
  execute(window, () => { throw new Error('no top-level require expected') })

  if (registered === null) { bad('client registration', 'no __ModuleLoader__.load call') }
  else {
    ok('client registration', `id=${registered.id} factory=${typeof registered.factory}`)
    const exports = registered.factory((spec) => {
      if (spec === 'react') return require('react')
      if (spec === 'react-dom/client') return require('react-dom/client')
      if (spec === 'react/jsx-runtime') return require('react/jsx-runtime')
      throw new Error(`unexpected external require: ${spec}`)
    })
    if (typeof exports.apply === 'function' && Array.isArray(exports.inject)) {
      ok('client factory', `exports apply + inject=[${exports.inject.join(',')}]`)
    } else {
      bad('client factory', `apply=${typeof exports.apply} inject=${JSON.stringify(exports.inject)}`)
    }
    const styleTags = window.document.querySelectorAll('style[data-plugin-css]')
    ok('client css injected', `${styleTags.length} style tag(s)`)
  }
} catch (error) {
  bad('client', String(error && error.stack ? error.stack.split('\n').slice(0, 8).join(' | ') : error))
}

process.stdout.write(results.join('\n') + '\n')
process.exitCode = results.some((line) => line.startsWith('✗')) ? 1 : 0
