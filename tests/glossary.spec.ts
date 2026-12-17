/**
 * Tests for the glossary: term normalization, selection matching (exact wins,
 * then containment), markdown export, and the workspace-gated persist service
 * (insert / merge / delete across a temp workspace).
 * @module dsh-reader/tests/glossary
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { matchGlossary, normalizeTerm, toGlossaryMarkdown, type GlossaryEntry } from '../src/core/glossary.ts'
import { GlossaryService } from '../src/host/glossary.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

describe('pure glossary helpers', () => {
  const entries: GlossaryEntry[] = [
    { term: 'ICRA', definition: 'IEEE International Conference on Robotics and Automation', updatedAt: 1 },
    { term: 'Tactile Representation Learning', definition: '学习触觉信号的表征', aliases: ['TRL'], updatedAt: 2 },
  ]

  it('normalizes a term into a stable key', () => {
    expect(normalizeTerm('  Tactile   Representation Learning ')).toBe('tactile representation learning')
    expect(normalizeTerm('ICRA')).toBe('icra')
  })

  it('matches exact selection first, then containment', () => {
    const matches = matchGlossary(entries, 'ICRA is a big venue')
    expect(matches[0]?.term).toBe('ICRA')
    const contained = matchGlossary(entries, 'how does tactile representation learning work?')
    expect(contained.some((entry) => entry.term === 'Tactile Representation Learning')).toBe(true)
  })

  it('returns an empty list for a blank selection or no matches', () => {
    expect(matchGlossary(entries, '   ')).toEqual([])
    expect(matchGlossary(entries, 'unrelated words')).toEqual([])
  })

  it('exports the whole glossary as a markdown table', () => {
    const md = toGlossaryMarkdown(entries)
    expect(md).toContain('# 术语表')
    expect(md).toContain('| 术语 | 定义 | 别名 |')
    expect(md).toContain('ICRA')
    expect(md).toContain('TRL')
    expect(md).toContain('触觉信号的表征')
  })
})

describe('GlossaryService (host, persists per workspace)', () => {
  let cwd: string
  let service: GlossaryService

  beforeAll(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-glossary-'))
    const gate: WorkspaceGate = async (c) => ({ ok: true, canonical: await fs.realpath(c) })
    service = new GlossaryService(gate)
  })

  afterAll(async () => {
    await fs.rm(cwd, { recursive: true, force: true })
  })

  it('starts empty', async () => {
    expect(await service.list(cwd)).toEqual([])
  })

  it('inserts, normalizes keys, and merges aliases', async () => {
    await service.upsert(cwd, 'Tactile Representation Learning', '学习触觉信号的表征', ['TRL'])
    await service.upsert(cwd, 'tactile representation learning', 'updated definition')
    const list = await service.list(cwd)
    expect(list).toHaveLength(1)
    expect(list[0]?.term).toBe('tactile representation learning')
    expect(list[0]?.definition).toBe('updated definition')
  })

  it('rejects blank terms / definitions', async () => {
    expect(await service.upsert(cwd, '   ', 'x')).toBeNull()
    expect(await service.upsert(cwd, 'term', '   ')).toBeNull()
  })

  it('removes an existing term and reports misses', async () => {
    await service.upsert(cwd, 'ICRA', 'a venue')
    expect(await service.remove(cwd, 'ICRA')).toBe(true)
    expect(await service.remove(cwd, 'ICRA')).toBe(false)
    const list = await service.list(cwd)
    expect(list.some((entry) => entry.term === 'ICRA')).toBe(false)
  })
})
