/**
 * Workspace-gate pure logic tests: prefix normalization and containment,
 * which are the security core of every /dsh-reader file operation.
 */

import { describe, expect, it } from 'vitest'
import { isPathInside, normalizeForPrefix } from '../src/host/gate.ts'

describe('normalizeForPrefix', () => {
  it('collapses Windows separators and trailing slashes', () => {
    expect(normalizeForPrefix('C:\\work\\library\\')).toBe(process.platform === 'win32' ? 'c:/work/library' : 'C:/work/library')
  })
})

describe('isPathInside', () => {
  it('accepts the root itself', () => {
    expect(isPathInside('/home/u/work', '/home/u/work')).toBe(true)
  })

  it('accepts a direct child', () => {
    expect(isPathInside('/home/u/work', '/home/u/work/library')).toBe(true)
  })

  it('accepts a nested descendant', () => {
    expect(isPathInside('/home/u/work', '/home/u/work/library/sub/a.pdf')).toBe(true)
  })

  it('rejects a sibling with a shared prefix', () => {
    expect(isPathInside('/home/u/work', '/home/u/work-other/x')).toBe(false)
  })

  it('rejects an escape that resolves outside the root', () => {
    // isPathInside is a pure prefix check; the caller resolves `..` segments
    // first (path.resolve), so the escape case is judged on the resolved path.
    expect(isPathInside('/home/u/work/library', '/home/u/work/x')).toBe(false)
  })

  it('rejects empty inputs', () => {
    expect(isPathInside('', '/x')).toBe(false)
    expect(isPathInside('/x', '')).toBe(false)
  })
})