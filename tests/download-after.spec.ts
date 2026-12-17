/**
 * “After download” request parsing: only a literal `true` switches a step on,
 * and an all-off payload degrades to `undefined` so the host skips its hook.
 * @module dsh-reader/tests/download-after
 */

import { describe, expect, it } from 'vitest'
import { parseDownloadAfter } from '../src/core/download-after.ts'

describe('download “after” parsing', () => {
  it('returns undefined when nothing is requested', () => {
    expect(parseDownloadAfter({})).toBeUndefined()
    expect(parseDownloadAfter({ papers: [] })).toBeUndefined()
    expect(parseDownloadAfter({ after: {} })).toBeUndefined()
    expect(parseDownloadAfter({ after: { backlog: false, promote: false } })).toBeUndefined()
    expect(parseDownloadAfter({ after: 'promote' })).toBeUndefined()
    expect(parseDownloadAfter(null)).toBeUndefined()
    expect(parseDownloadAfter(undefined)).toBeUndefined()
  })

  it('accepts only the booleans, not truthy stand-ins', () => {
    // This runs on untrusted input: `"true"` / `1` must not enable a move.
    expect(parseDownloadAfter({ after: { backlog: 'true', promote: 1 } })).toBeUndefined()
    expect(parseDownloadAfter({ after: { backlog: true, promote: 'yes' } })).toEqual({ backlog: true })
  })

  it('keeps exactly the switches that are on', () => {
    expect(parseDownloadAfter({ after: { backlog: true } })).toEqual({ backlog: true })
    expect(parseDownloadAfter({ after: { promote: true } })).toEqual({ promote: true })
    expect(parseDownloadAfter({ after: { backlog: true, promote: true } })).toEqual({ backlog: true, promote: true })
  })
})
