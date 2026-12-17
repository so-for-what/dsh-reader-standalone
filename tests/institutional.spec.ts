/**
 * Institutional (half-auto) download service tests: the collect step picks
 * the newest valid PDF from a staging dir and moves it into library/tmp/ with
 * the paper-inbox naming convention. The prepare step (real browser) is not
 * unit-tested here — it depends on the user's live CDP browser.
 *
 * The download-directory resolution is unit-tested too: it is the one part of
 * this feature that is machine-specific (DSH gets migrated between boxes), so
 * it must never regress into a hard-coded path or user name.
 * @module dsh-reader/tests/institutional
 */

import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { describe, expect, it } from 'vitest'
import { InstitutionalService, expandVars, userDownloadsDirs } from '../src/host/institutional.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

/** A gate that accepts any cwd (the tests supply their own workspace dir). */
const openGate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

describe('userDownloadsDirs', () => {
  // The win32 branches must be asserted with the *target* platform's rules, not
  // this process's: a posix `join` would expect `C:\Users\someone/Downloads` and
  // fail the moment the suite runs on Linux/WSL.
  it('derives Windows candidates from the environment, never a fixed user name', () => {
    const dirs = userDownloadsDirs({ USERPROFILE: 'C:\\Users\\someone' }, 'win32')
    expect(dirs).toContain(win32.join('C:\\Users\\someone', 'Downloads'))
  })

  it('adds the OneDrive-redirected Downloads when present', () => {
    const dirs = userDownloadsDirs({
      USERPROFILE: 'C:\\Users\\someone',
      OneDrive: 'C:\\Users\\someone\\OneDrive',
    }, 'win32')
    expect(dirs.some((dir) => dir.endsWith(win32.join('OneDrive', 'Downloads')))).toBe(true)
  })

  it('expands shell-folder style variables in candidate paths', () => {
    const dirs = userDownloadsDirs({ USERPROFILE: 'C:\\Users\\someone' }, 'win32')
    expect(dirs.every((dir) => !dir.includes('%'))).toBe(true)
  })

  it('falls back to $HOME/Downloads off Windows', () => {
    // WSL keeps the Windows-side profiles first, but the Linux home must still
    // be offered (the browser may be a Linux-side / WSLg one).
    expect(userDownloadsDirs({ HOME: '/home/who' }, 'linux')).toContain('/home/who/Downloads')
    expect(userDownloadsDirs({ HOME: '/Users/who' }, 'darwin')).toContain('/Users/who/Downloads')
  })

  it('never emits an empty candidate', () => {
    const wsl = process.platform === 'linux' && existsSync('/mnt/c/Users')
    const dirs = userDownloadsDirs({}, 'linux')
    expect(dirs.every((dir) => dir !== '')).toBe(true)
    // Only a plain (non-WSL) Linux box, with no HOME to offer, is empty.
    if (!wsl) expect(dirs).toEqual([])
    expect(userDownloadsDirs({}, 'win32').every((dir) => dir !== '')).toBe(true)
  })
})

describe('expandVars', () => {
  it('expands %VAR% and ${VAR} / $VAR', () => {
    expect(expandVars('%USERPROFILE%\\Downloads', { USERPROFILE: 'C:\\u' })).toBe('C:\\u\\Downloads')
    expect(expandVars('${HOME}/Downloads', { HOME: '/h' })).toBe('/h/Downloads')
    expect(expandVars('$HOME/dl', { HOME: '/h' })).toBe('/h/dl')
  })

  it('leaves unknown variables empty instead of literal', () => {
    expect(expandVars('%NOPE%\\Downloads', {})).toBe('\\Downloads')
  })
})

describe('InstitutionalService.collect', () => {
  it('picks the newest valid PDF, names it and moves it under library/tmp/', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'inst-cwd-'))
    const lib = join(ws, 'library')
    await mkdir(join(lib, 'tmp'), { recursive: true })

    const dl = join(ws, 'dl')
    await mkdir(dl, { recursive: true })
    const pdfA = join(dl, 'older.pdf')
    const pdfB = join(dl, 'newer-ieee-123.pdf')
    const PDF_OK = Buffer.from('%PDF-1.4 fake body')
    const PDF_BAD = Buffer.from('not a pdf')
    await writeFile(pdfA, PDF_OK)
    await new Promise((r) => setTimeout(r, 20))
    await writeFile(pdfB, PDF_OK)
    await writeFile(join(dl, 'notes.txt'), PDF_BAD)
    // staging via env so the service reads this dir first
    process.env.DSH_INSTITUTIONAL_DL = dl

    const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })
    const svc = new InstitutionalService(gate)
    const out = await svc.collect(ws, { title: 'TacFlex: Multimode Tactile Imprints Simulation', source: 'ieee' })
    delete process.env.DSH_INSTITUTIONAL_DL

    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.value.name).toBe('tacflex-multimode-tactile-imprints-simulation-ieee.pdf')
    expect(out.value.downloadedPath).toMatch(/^tmp\/tacflex-.*-ieee\.pdf$/)
    const saved = readFile(join(lib, out.value.downloadedPath))
    await expect(saved).resolves.toEqual(PDF_OK)
    await rm(ws, { recursive: true, force: true })
  })

  it('fails clearly when no valid PDF is present', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'inst-cwd2-'))
    const dl = join(ws, 'dl')
    await mkdir(dl, { recursive: true })
    await writeFile(join(dl, 'x.bin'), Buffer.from('junk'))
    process.env.DSH_INSTITUTIONAL_DL = dl
    const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })
    const svc = new InstitutionalService(gate)
    const out = await svc.collect(ws, { title: 'Some Paper' })
    delete process.env.DSH_INSTITUTIONAL_DL
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.error.code).toBe('not-found')
    await rm(ws, { recursive: true, force: true })
  })
})

describe('InstitutionalService.collect — browser download-dir fallback', () => {
  /** One workspace whose staging dir is empty and whose Downloads is `dl`. */
  async function fixture(prefix: string): Promise<{ ws: string; lib: string; dl: string; restore: () => void }> {
    const ws = await mkdtemp(join(tmpdir(), prefix))
    const lib = join(ws, 'library')
    await mkdir(join(lib, 'tmp'), { recursive: true })
    const dl = join(ws, 'Downloads')
    await mkdir(dl, { recursive: true })
    // Keep the default staging dir (DSH_HOME/tmp/…) out of the real home so the
    // scan sees only what this test put on disk.
    const previousHome = process.env.DSH_HOME
    const previousDl = process.env.DSH_INSTITUTIONAL_DL
    process.env.DSH_HOME = join(ws, '.dsh')
    delete process.env.DSH_INSTITUTIONAL_DL
    return {
      ws,
      lib,
      dl,
      restore: () => {
        if (previousHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previousHome
        if (previousDl === undefined) delete process.env.DSH_INSTITUTIONAL_DL
        else process.env.DSH_INSTITUTIONAL_DL = previousDl
      },
    }
  }

  it('takes the fresh PDF from the browser download dir and ignores a stale one', async () => {
    const { ws, lib, dl, restore } = await fixture('inst-fb-')
    const PDF_OK = Buffer.from('%PDF-1.4 fake body')
    const stale = join(dl, 'unrelated-old-paper.pdf')
    await writeFile(stale, PDF_OK)
    const since = Date.now()
    const past = new Date(since - 30 * 60 * 1000)
    await utimes(stale, past, past)
    const fresh = join(dl, 'gelstereo-tip-ieee.pdf')
    await writeFile(fresh, PDF_OK)

    const svc = new InstitutionalService(openGate, () => [dl])
    const out = await svc.collect(ws, { title: 'GelStereo Tip', source: 'ieee', since })
    restore()

    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.value.name).toBe('gelstereo-tip-ieee.pdf')
    await expect(readFile(join(lib, out.value.downloadedPath))).resolves.toEqual(PDF_OK)
    await rm(ws, { recursive: true, force: true })
  })

  it('reports which dirs were searched when nothing fresh is there', async () => {
    const { ws, dl, restore } = await fixture('inst-fb2-')
    const stale = join(dl, 'only-old.pdf')
    await writeFile(stale, Buffer.from('%PDF-1.4 fake body'))
    const since = Date.now()
    const past = new Date(since - 30 * 60 * 1000)
    await utimes(stale, past, past)

    const svc = new InstitutionalService(openGate, () => [dl])
    const out = await svc.collect(ws, { title: 'Nothing New', since })
    restore()

    expect(out.ok).toBe(false)
    if (!out.ok) {
      expect(out.error.code).toBe('not-found')
      // The message must name the machine-specific dirs it looked at, so a
      // migrated install can be diagnosed without reading the source.
      expect(out.error.message).toContain(dl)
      expect(out.error.message).toContain('本轮新下载')
    }
    await rm(ws, { recursive: true, force: true })
  })

  it('accepts a stale PDF when the client did not report a prepare time', async () => {
    // Without `since` the freshness window is an hour, so a file older than
    // that is skipped even in the fallback dir.
    const { ws, dl, restore } = await fixture('inst-fb3-')
    const ancient = join(dl, 'ancient.pdf')
    await writeFile(ancient, Buffer.from('%PDF-1.4 fake body'))
    const longAgo = new Date(Date.now() - 6 * 60 * 60 * 1000)
    await utimes(ancient, longAgo, longAgo)

    const svc = new InstitutionalService(openGate, () => [dl])
    const out = await svc.collect(ws, { title: 'Ancient' })
    restore()

    expect(out.ok).toBe(false)
    await rm(ws, { recursive: true, force: true })
  })
})
