/**
 * Tests for the collapsible toolbar preference: the space-saving fold state of
 * the AI composer / recommender config is persisted (parsed from localStorage
 * or the in-memory fallback), so a collapsed region stays collapsed across
 * reloads without re-requesting the user's choice.
 * @module dsh-reader/tests/use-collapsible
 */

import { describe, expect, it } from 'vitest'
import { readStoredCollapsed } from '../src/client/use-collapsible.ts'

describe('readStoredCollapsed', () => {
  it('defaults to the fallback when nothing is stored', () => {
    expect(readStoredCollapsed('k', true, null)).toBe(true)
    expect(readStoredCollapsed('k', true, '')).toBe(true)
    expect(readStoredCollapsed('k', false, null)).toBe(false)
  })

  it('parses plain "1"/"0" and "true"/"false"', () => {
    expect(readStoredCollapsed('k', true, '1')).toBe(true)
    expect(readStoredCollapsed('k', true, '0')).toBe(false)
    expect(readStoredCollapsed('k', false, 'true')).toBe(true)
    expect(readStoredCollapsed('k', false, 'false')).toBe(false)
  })

  it('parses JSON booleans', () => {
    expect(readStoredCollapsed('k', true, 'true')).toBe(true)
    expect(readStoredCollapsed('k', true, 'false')).toBe(false)
  })

  it('falls back on malformed values', () => {
    expect(readStoredCollapsed('k', true, 'garbage')).toBe(true)
    expect(readStoredCollapsed('k', false, '{"yes":1}')).toBe(false)
  })
})
