/**
 * Tests for the "thinking intensity" (reasoning effort) selector helpers:
 * the dropdown rows, the <select> value resolution, and the payload mapping
 * must all derive from one pure decision so the rendered UI, the run path, and
 * the persisted thread never drift apart.
 * @module dsh-reader/tests/effort-select
 */

import { describe, expect, it } from 'vitest'
import type { ModelOption } from '../src/core/types.ts'
import {
  effortChoices,
  effortFromChoice,
  effortLabel,
  selectedEffortValue,
  supportsEffort,
} from '../src/client/effort-select.ts'

const DEFAULT_LABEL = '跟随默认'

const withEfforts = (efforts: Array<{ id: string; name: string }>, defaultEffort?: string): ModelOption => ({
  provider: 'ustc',
  id: 'deepseek-v4-flash-ascend',
  reasoning: { efforts, ...(defaultEffort !== undefined ? { defaultEffort } : {}) },
})

describe('supportsEffort', () => {
  it('is false when the model has no reasoning menu', () => {
    expect(supportsEffort(undefined)).toBe(false)
    expect(supportsEffort({ provider: 'ustc', id: 'm1' })).toBe(false)
    expect(supportsEffort({ provider: 'ustc', id: 'm1', reasoning: { efforts: [] } })).toBe(false)
  })

  it('is true when the model exposes at least one effort', () => {
    expect(supportsEffort(withEfforts([{ id: 'medium', name: '中' }]))).toBe(true)
  })
})

describe('effortChoices', () => {
  it('returns empty for a model without a menu', () => {
    expect(effortChoices(undefined, DEFAULT_LABEL)).toEqual([])
    expect(effortChoices({ efforts: [] }, DEFAULT_LABEL)).toEqual([])
  })

  it('prepends a "follow default" row when no adapter default is configured', () => {
    const choices = effortChoices(
      { efforts: [{ id: 'low', name: '轻' }, { id: 'high', name: '深' }] },
      DEFAULT_LABEL,
    )
    expect(choices).toEqual([
      { value: '', label: DEFAULT_LABEL },
      { value: 'low', label: '轻' },
      { value: 'high', label: '深' },
    ])
  })

  it('omits the "follow default" row when the model has an adapter default', () => {
    const choices = effortChoices(
      { efforts: [{ id: 'low', name: '轻' }, { id: 'high', name: '深' }], defaultEffort: 'low' },
      DEFAULT_LABEL,
    )
    expect(choices).toEqual([
      { value: 'low', label: '轻' },
      { value: 'high', label: '深' },
    ])
  })
})

describe('selectedEffortValue', () => {
  it('prefers the explicit user pick', () => {
    expect(selectedEffortValue({ defaultEffort: 'low' }, 'high')).toBe('high')
    expect(selectedEffortValue(undefined, 'low')).toBe('low')
  })

  it('falls back to the model default', () => {
    expect(selectedEffortValue({ defaultEffort: 'high' }, undefined)).toBe('high')
  })

  it('falls back to the empty "follow default" row', () => {
    expect(selectedEffortValue(undefined, undefined)).toBe('')
    expect(selectedEffortValue({ defaultEffort: '' }, '')).toBe('')
  })
})

describe('effortFromChoice', () => {
  it('maps an empty row back to "no pick"', () => {
    expect(effortFromChoice('')).toBeUndefined()
  })
  it('keeps a concrete effort id', () => {
    expect(effortFromChoice('medium')).toBe('medium')
  })
})

describe('effortLabel', () => {
  it('resolves the label of the effective pick (user pick wins over default)', () => {
    const reasoning = { efforts: [{ id: 'low', name: '轻' }, { id: 'high', name: '深' }], defaultEffort: 'low' }
    const choices = effortChoices(reasoning, DEFAULT_LABEL)
    expect(effortLabel(choices, 'high', reasoning)).toBe('深')
    expect(effortLabel(choices, undefined, reasoning)).toBe('轻')
  })

  it('resolves the "follow default" label when nothing is picked and no default exists', () => {
    const reasoning = { efforts: [{ id: 'low', name: '轻' }] }
    const choices = effortChoices(reasoning, DEFAULT_LABEL)
    expect(effortLabel(choices, undefined, reasoning)).toBe(DEFAULT_LABEL)
  })
})
