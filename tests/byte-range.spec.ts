/**
 * Byte-range parsing tests.
 *
 * Range support is what lets PDF.js open a large paper without downloading it
 * whole, so the parsing has to be exactly right: a wrong verdict either sends
 * 30 MB when 500 KB was asked for, or answers a legal request with an error and
 * makes the reader fall back to downloading everything.
 */

import { describe, expect, it } from 'vitest'
import { parseByteRange } from '../src/host/byte-range.ts'

describe('parseByteRange', () => {
  it('treats a missing or empty header as "send everything"', () => {
    expect(parseByteRange(undefined, 100)).toBe('none')
    expect(parseByteRange('', 100)).toBe('none')
    expect(parseByteRange('   ', 100)).toBe('none')
  })

  it('parses a closed range', () => {
    expect(parseByteRange('bytes=0-99', 100)).toEqual({ start: 0, end: 99 })
    expect(parseByteRange('bytes=10-20', 100)).toEqual({ start: 10, end: 20 })
    expect(parseByteRange('bytes=0-0', 100)).toEqual({ start: 0, end: 0 })
  })

  it('parses an open-ended range as "to the end"', () => {
    expect(parseByteRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 })
  })

  it('parses a suffix range as the last N bytes', () => {
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    // Asking for more than the file has yields the whole file, not an error.
    expect(parseByteRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 })
  })

  it('clamps an end past EOF', () => {
    expect(parseByteRange('bytes=50-999', 100)).toEqual({ start: 50, end: 99 })
  })

  it('tolerates surrounding whitespace', () => {
    expect(parseByteRange('  bytes=5-9  ', 100)).toEqual({ start: 5, end: 9 })
  })

  it('reports unsatisfiable ranges', () => {
    expect(parseByteRange('bytes=100-', 100)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=-0', 100)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-', 0)).toBe('unsatisfiable')
  })

  it('falls back to the whole file on anything it does not implement', () => {
    // Not our unit: an unknown unit is ignored, per RFC 9110.
    expect(parseByteRange('items=0-10', 100)).toBe('invalid')
    expect(parseByteRange('bytes=abc', 100)).toBe('invalid')
    expect(parseByteRange('bytes=-', 100)).toBe('invalid')
    expect(parseByteRange('bytes=20-10', 100)).toBe('invalid')
    // Multi-range would need a multipart body; answering with everything is a
    // legal response and no client we serve asks for it.
    expect(parseByteRange('bytes=0-1,5-6', 100)).toBe('invalid')
  })
})
