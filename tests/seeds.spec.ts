/**
 * Seed selection: which read papers seed a search, how a file name becomes a
 * title, and how an untrusted seed list is sanitized.
 * @module dsh-reader/tests/seeds
 */

import { describe, expect, it } from 'vitest'
import { MAX_SEED_TITLES, normalizeSeedTitles, selectSeeds, titleFromFileName } from '../src/core/seeds.ts'
import type { SeedProgress } from '../src/core/seeds.ts'

describe('titleFromFileName', () => {
  it('strips the arXiv id tail and turns separators into spaces', () => {
    expect(titleFromFileName('gelstereo-tip-a-spherical-fingertip-sensor-2607.12345v1.pdf'))
      .toBe('gelstereo tip a spherical fingertip sensor')
    expect(titleFromFileName('正式/触觉/TacForeSight-2509.00001.pdf')).toBe('TacForeSight')
  })

  it('keeps an id-only name instead of returning nothing', () => {
    expect(titleFromFileName('2607.12345.pdf')).toBe('2607.12345')
  })

  it('handles markdown sidecars and no extension', () => {
    expect(titleFromFileName('gelstereo-tip-2607.12345.pdf.summary.md')).toBe('gelstereo tip 2607 12345 pdf summary')
    expect(titleFromFileName('Some Paper')).toBe('Some Paper')
  })
})

describe('selectSeeds', () => {
  const items: Record<string, SeedProgress> = {
    'a-read-2607.11111.pdf': { status: 'done', updatedAt: 300 },
    'b-reading-2607.22222.pdf': { status: 'reading', updatedAt: 200 },
    'c-todo-2607.33333.pdf': { status: 'todo', updatedAt: 100 },
    'd-starred-2607.44444.pdf': { status: 'todo', starred: true, updatedAt: 400 },
  }

  it('keeps only what the user is reading or has finished, newest first', () => {
    expect(selectSeeds(items).map((seed) => seed.rel))
      .toEqual(['a-read-2607.11111.pdf', 'b-reading-2607.22222.pdf'])
  })

  it('does not seed from a starred-but-unread paper', () => {
    // A bookmark is not evidence the direction was studied.
    expect(selectSeeds(items).some((seed) => seed.rel === 'd-starred-2607.44444.pdf')).toBe(false)
  })

  it('caps the list', () => {
    const many = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`p${i}-2607.1000${i}.pdf`, { status: 'done' as const, updatedAt: i }]),
    )
    expect(selectSeeds(many)).toHaveLength(MAX_SEED_TITLES)
    expect(selectSeeds(many, 2)).toHaveLength(2)
    expect(selectSeeds(many, 0)).toHaveLength(0)
  })

  it('returns nothing for an empty store', () => {
    expect(selectSeeds({})).toEqual([])
  })
})

describe('normalizeSeedTitles', () => {
  it('keeps trimmed, non-empty strings and drops everything else', () => {
    expect(normalizeSeedTitles(['  A Paper  ', '', 42, null, 'B'])).toEqual(['A Paper', 'B'])
  })

  it('de-duplicates case-insensitively and caps the count', () => {
    expect(normalizeSeedTitles(['A Paper', 'a paper', 'B'])).toEqual(['A Paper', 'B'])
    expect(normalizeSeedTitles(['a', 'b', 'c', 'd'])).toHaveLength(MAX_SEED_TITLES)
  })

  it('drops absurdly long entries rather than truncating them', () => {
    expect(normalizeSeedTitles(['x'.repeat(400)])).toEqual([])
  })

  it('is a no-op on a non-array', () => {
    expect(normalizeSeedTitles(undefined)).toEqual([])
    expect(normalizeSeedTitles('a paper')).toEqual([])
  })
})
