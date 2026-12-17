/**
 * Shared atomic JSON persistence tests: temp-file + rename writes, corrupt-file
 * recovery, and per-file serialisation of read-modify-write cycles (two
 * concurrent updates cannot lose each other's change).
 * @module dsh-reader/tests/atomic
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readJsonFile, serializeWrite, writeJsonFile } from '../src/host/atomic.ts'

let dir: string

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-atomic-'))
})

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('atomic JSON persistence', () => {
  it('writes and reads a JSON file (parent dirs created)', async () => {
    const file = path.join(dir, 'nested/state.json')
    await writeJsonFile(file, { items: { a: 1 } })
    expect(await readJsonFile(file)).toEqual({ items: { a: 1 } })
  })

  it('returns null for missing or corrupt files', async () => {
    expect(await readJsonFile(path.join(dir, 'absent.json'))).toBeNull()
    const bad = path.join(dir, 'bad.json')
    await fs.writeFile(bad, '{not json')
    expect(await readJsonFile(bad)).toBeNull()
  })

  it('never leaves a partial file behind (atomic replace)', async () => {
    const file = path.join(dir, 'swap.json')
    await writeJsonFile(file, { n: 1 })
    await writeJsonFile(file, { n: 2 })
    expect(await readJsonFile(file)).toEqual({ n: 2 })
    // No temp litter next to the target.
    const entries = await fs.readdir(dir)
    expect(entries.filter((name) => name.includes('.tmp-'))).toEqual([])
  })

  it('serialises concurrent read-modify-write cycles per file', async () => {
    const file = path.join(dir, 'counter.json')
    await writeJsonFile(file, { n: 0 })
    const bump = (): Promise<number> =>
      serializeWrite(file, async () => {
        const value = ((await readJsonFile(file)) as { n: number } | null) ?? { n: 0 }
        value.n += 1
        await writeJsonFile(file, value)
        return value.n
      })
    // Without serialisation, racing read-modify-write cycles would both read
    // n=0 and end at n=1; the chain guarantees both increments land.
    const [a, b] = await Promise.all([bump(), bump()])
    expect(a).toBe(1)
    expect(b).toBe(2)
    expect(await readJsonFile(file)).toEqual({ n: 2 })
  })
})
