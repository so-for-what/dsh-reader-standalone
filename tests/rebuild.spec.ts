/**
 * Build-alignment tests: the pure staleness judgement, plus the host controller
 * driven against a throwaway package tree.
 *
 * The controller is the risky half — it spawns `pnpm run build` — so the tests
 * never touch the real package: they build a fake root whose `package.json`
 * points both scripts at a node one-liner that touches the artefacts. That way
 * the interesting assertions (only the stale side runs, exit codes are re-checked
 * against the disk, the lock prevents two builds) are real behaviour rather than
 * a mock's opinion.
 *
 * @module dsh-reader/tests/rebuild
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { anyStale, judgeStaleness, tailLog, type RebuildMtimes } from '../src/core/rebuild.ts'
import { RebuildService, findPackageRoot, REBUILD_DISABLE_ENV } from '../src/host/rebuild.ts'

/** Build a mtime bundle with explicit numbers. */
function mtimes(src: number, lib: number, web: number): RebuildMtimes {
  return { src, lib, web }
}

describe('core rebuild (staleness judgement)', () => {
  it('marks a side stale only when src is newer', () => {
    expect(judgeStaleness(mtimes(200, 100, 300))).toEqual({ lib: true, web: false })
    expect(judgeStaleness(mtimes(100, 200, 200))).toEqual({ lib: false, web: false })
    expect(judgeStaleness(mtimes(200, 100, 100))).toEqual({ lib: true, web: true })
  })

  it('treats a missing artefact (timestamp 0) as stale', () => {
    // A never-built checkout reports stale rather than aligned: that is the
    // failure mode that serves nothing at all.
    expect(judgeStaleness(mtimes(1, 0, 0))).toEqual({ lib: true, web: true })
  })

  it('knows when nothing needs doing', () => {
    expect(anyStale({ lib: false, web: false })).toBe(false)
    expect(anyStale({ lib: true, web: false })).toBe(true)
    expect(anyStale({ lib: false, web: true })).toBe(true)
  })

  it('keeps a bounded log tail', () => {
    expect(tailLog('short')).toBe('short')
    const trimmed = tailLog('x'.repeat(100), 10)
    expect(trimmed.endsWith('x'.repeat(10))).toBe(true)
    expect(trimmed.length).toBeLessThan(20)
  })
})

describe('findPackageRoot', () => {
  it('finds this package from the module directory', () => {
    const root = findPackageRoot()
    expect(root).not.toBeNull()
    expect(path.basename(root as string)).toBe('dsh-reader')
  })

  it('returns null when no source tree is reachable', async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-nopkg-'))
    try {
      expect(findPackageRoot(empty)).toBeNull()
    } finally {
      await fs.rm(empty, { recursive: true, force: true })
    }
  })
})

/**
 * A throwaway package root whose "build" scripts only touch the artefacts.
 *
 * `fail-lib` / `fail-web` make one step exit non-zero, `noop-lib` exits 0
 * WITHOUT writing `lib/` — the case where trusting the exit code would report a
 * successful alignment that did not happen.
 */
async function makeFakePackage(mode: 'ok' | 'fail-lib' | 'noop-lib' = 'ok'): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-rebuild-'))
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  await fs.mkdir(path.join(root, 'lib'), { recursive: true })
  await fs.mkdir(path.join(root, 'web'), { recursive: true })
  await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export {}\n', 'utf8')

  const touch = (rel: string): string => `require('fs').writeFileSync(${JSON.stringify(rel)}, '')`
  const libScript = mode === 'fail-lib'
    ? 'process.exit(3)'
    : mode === 'noop-lib'
      ? 'process.exit(0)'
      : `require('fs').mkdirSync('lib',{recursive:true});${touch('lib/index.js')};${touch('lib/client.js')};${touch('lib/server.js')};${touch('lib/mcp.js')}`
  const webScript = `require('fs').mkdirSync('web',{recursive:true});${touch('web/index.html')}`

  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: 'fake-reader',
    private: true,
    scripts: {
      build: `node -e "${libScript.replace(/"/g, '\\"')}"`,
      'build:web': `node -e "${webScript.replace(/"/g, '\\"')}"`,
    },
  }, null, 2), 'utf8')
  return root
}

/** Age the artefacts so `src/` is unambiguously newer. */
async function ageArtefacts(root: string): Promise<void> {
  const past = new Date(Date.now() - 60_000)
  const targets = [
    'lib/index.js', 'lib/client.js', 'lib/server.js', 'lib/mcp.js', 'web/index.html',
  ]
  for (const rel of targets) {
    await fs.utimes(path.join(root, rel), past, past).catch(() => undefined)
  }
}

/** Wait for the run to settle (the service starts it without awaiting). */
async function settle(service: RebuildService, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const status = await service.status()
    if (status.state !== 'running') return status.state
    if (Date.now() > deadline) throw new Error('rebuild did not settle')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

let roots: string[] = []

beforeEach(() => { roots = [] })

afterEach(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true })
})

describe('RebuildService', () => {
  it('reports both sides stale on a checkout that was never built', async () => {
    const root = await makeFakePackage()
    roots.push(root)
    const service = new RebuildService(root)
    const status = await service.status()
    expect(status.state).toBe('idle')
    expect(status.stale).toEqual({ lib: true, web: true })
  })

  it('refuses to run when both sides are already aligned', async () => {
    const root = await makeFakePackage()
    roots.push(root)
    // Artefacts written a moment ago are newer than the source file.
    await fs.utimes(path.join(root, 'src', 'index.ts'), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
    for (const rel of ['lib/index.js', 'lib/client.js', 'lib/server.js', 'lib/mcp.js', 'web/index.html']) {
      await fs.writeFile(path.join(root, rel), '', 'utf8')
    }
    const service = new RebuildService(root)
    const result = await service.start()
    expect(result.started).toBe(false)
    expect(result.reason).toBe('aligned')
  })

  it('rebuilds only the stale side and settles as done', async () => {
    const root = await makeFakePackage()
    roots.push(root)
    // Make lib/ current but leave web/ missing → only the standalone UI is stale.
    for (const rel of ['lib/index.js', 'lib/client.js', 'lib/server.js', 'lib/mcp.js']) {
      await fs.writeFile(path.join(root, rel), '', 'utf8')
    }
    const future = new Date(Date.now() + 60_000)
    for (const rel of ['lib/index.js', 'lib/client.js', 'lib/server.js', 'lib/mcp.js']) {
      await fs.utimes(path.join(root, rel), future, future)
    }
    await fs.utimes(path.join(root, 'src', 'index.ts'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))

    const service = new RebuildService(root)
    expect((await service.status()).stale).toEqual({ lib: false, web: true })

    const result = await service.start()
    expect(result.started).toBe(true)
    expect(result.reason).toBeNull()

    const state = await settle(service)
    const status = await service.status()
    expect(state).toBe('done')
    expect(status.stale).toEqual({ lib: false, web: false })
    // lib/ was never rebuilt → no restart is owed, and the status records that
    // only web/ was touched (the client refreshes on `web`).
    expect(status.restartRequired).toBe(false)
    expect(status.rebuilt).toEqual(['web'])
    expect(status.finishedAt).not.toBeNull()
    expect(status.log).toContain('build:web')
    // The lock is released when the run settles.
    await expect(fs.access(path.join(root, '.rebuild.lock'))).rejects.toThrow()
  })

  it('flags a restart when lib/ really was rebuilt', async () => {
    const root = await makeFakePackage()
    roots.push(root)
    const service = new RebuildService(root)
    const result = await service.start()
    expect(result.started).toBe(true)
    expect(await settle(service)).toBe('done')
    const status = await service.status()
    expect(status.restartRequired).toBe(true)
    // This fixture starts with BOTH sides stale, so both were rebuilt.
    expect(status.rebuilt).toEqual(['lib', 'web'])
    expect(status.stale).toEqual({ lib: false, web: false })
  })

  it('reports a failed step and keeps the staleness visible', async () => {
    const root = await makeFakePackage('fail-lib')
    roots.push(root)
    const service = new RebuildService(root)
    await service.start()
    expect(await settle(service)).toBe('failed')
    const status = await service.status()
    expect(status.state).toBe('failed')
    expect(status.step).toBe('lib')
    expect(status.message).toContain('exited with 3')
    // The lib/ artefacts were not written, so the drift is still there.
    expect(status.stale.lib).toBe(true)
    expect(status.restartRequired).toBe(false)
  })

  it('does not trust exit 0: an artefact still older than src counts as failed', async () => {
    // `noop-lib` exits 0 without writing lib/ — reporting "done" here is exactly
    // the drift this feature exists to end.
    const root = await makeFakePackage('noop-lib')
    roots.push(root)
    const service = new RebuildService(root)
    await service.start()
    expect(await settle(service)).toBe('failed')
    const status = await service.status()
    expect(status.stale.lib).toBe(true)
    expect(status.message).toContain('still older than src/')
  })

  it('refuses a second run while one is in flight', async () => {
    const root = await makeFakePackage()
    roots.push(root)
    const service = new RebuildService(root)
    const first = await service.start()
    expect(first.started).toBe(true)
    const second = await service.start()
    expect(second.started).toBe(false)
    expect(second.reason).toBe('running')
    await settle(service)
  })

  it('honours the machine-wide lock left by another process', async () => {
    const root = await makeFakePackage()
    roots.push(root)
    await fs.writeFile(path.join(root, '.rebuild.lock'), 'other 1\n', 'utf8')
    const service = new RebuildService(root)
    const result = await service.start()
    expect(result.started).toBe(false)
    expect(result.reason).toBe('locked')
  })

  it('takes over a lock that is older than the stale window', async () => {
    const root = await makeFakePackage()
    roots.push(root)
    const lock = path.join(root, '.rebuild.lock')
    await fs.writeFile(lock, 'dead 1\n', 'utf8')
    const old = new Date(Date.now() - 60 * 60 * 1000)
    await fs.utimes(lock, old, old)
    const service = new RebuildService(root)
    const result = await service.start()
    expect(result.started).toBe(true)
    await settle(service)
  })

  it('can be switched off by the environment', async () => {
    const root = await makeFakePackage()
    roots.push(root)
    process.env[REBUILD_DISABLE_ENV] = '1'
    try {
      const service = new RebuildService(root)
      const result = await service.start()
      expect(result.started).toBe(false)
      expect(result.reason).toBe('disabled')
    } finally {
      delete process.env[REBUILD_DISABLE_ENV]
    }
  })

  it('explains itself when the source tree is unreachable', async () => {
    const service = new RebuildService(null)
    const result = await service.start()
    expect(result.started).toBe(false)
    expect(result.reason).toBe('no-package')
  })
})
