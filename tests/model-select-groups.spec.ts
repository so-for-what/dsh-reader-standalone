/**
 * Tests for the provider-grouped model dropdown: the grouping is ONE pure
 * decision shared by all four AI panels' `<select>` rows, so the assertions
 * pin ordering (providers in first-seen order, models in Host order within a
 * group), identity preservation, and empty-input behaviour.
 * @module dsh-reader/tests/model-select-groups
 */

import { describe, expect, it } from 'vitest'
import type { ModelOption } from '../src/core/types.ts'
import { coupledModelSelect, groupModelsByProvider, modelKeyOf, modelLabel, providerLabel } from '../src/client/model-select.ts'

const option = (provider: string, id: string): ModelOption => ({ provider, id })

describe('groupModelsByProvider', () => {
  it('groups models by provider in first-seen provider order', () => {
    const list = [
      option('qoder-cn', 'qmodel'),
      option('ustc', 'deepseek-flash'),
      option('qoder-cn', 'dmodel'),
      option('workbuddy', 'hy3'),
    ]
    expect(groupModelsByProvider(list).map(([provider]) => provider))
      .toEqual(['qoder-cn', 'ustc', 'workbuddy'])
  })

  it('keeps Host order within each group', () => {
    const list = [
      option('qoder-cn', 'qmodel'),
      option('qoder-cn', 'dmodel'),
      option('qoder-cn', 'gmodel'),
    ]
    expect(groupModelsByProvider(list)[0][1].map((model) => model.id))
      .toEqual(['qmodel', 'dmodel', 'gmodel'])
  })

  it('preserves the full option objects (keys must still serialize)', () => {
    const list = [option('ustc', 'deepseek-flash'), option('ustc', 'deepseek-v4-pro')]
    const [ , models] = groupModelsByProvider(list)[0]
    expect(models.map(modelKeyOf)).toEqual(['ustc\u0000deepseek-flash', 'ustc\u0000deepseek-v4-pro'])
  })

  it('does not interleave models when a provider reappears later', () => {
    const list = [
      option('a', 'a1'),
      option('b', 'b1'),
      option('a', 'a2'),
    ]
    const groups = groupModelsByProvider(list)
    expect(groups.map(([provider]) => provider)).toEqual(['a', 'b'])
    expect(groups[0][1].map((model) => model.id)).toEqual(['a1', 'a2'])
    expect(groups[1][1].map((model) => model.id)).toEqual(['b1'])
  })

  it('returns an empty array for an empty list', () => {
    expect(groupModelsByProvider([])).toEqual([])
  })

  it('does not mutate the input list', () => {
    const list = [option('a', 'a1'), option('b', 'b1'), option('a', 'a2')]
    const snapshot = [...list]
    groupModelsByProvider(list)
    expect(list).toEqual(snapshot)
  })

  it('splits a hundred-entry mixed catalog into per-gateway groups', () => {
    // The real shape: several local gateways, a dozen-plus routes each — the
    // reason the flat dropdown became unreadable.
    const list: ModelOption[] = []
    for (let i = 0; i < 14; i++) list.push(option('qoder-cn', `qoder-${i}`))
    for (let i = 0; i < 18; i++) list.push(option('workbuddy', `wb-${i}`))
    for (let i = 0; i < 2; i++) list.push(option('ustc', `ustc-${i}`))
    const groups = groupModelsByProvider(list)
    expect(groups.map(([provider, models]) => `${provider}:${models.length}`))
      .toEqual(['qoder-cn:14', 'workbuddy:18', 'ustc:2'])
  })
})

describe('coupledModelSelect (provider → model two-select pair)', () => {
  const LIST = [
    option('qoder-cn', 'qmodel'),
    option('qoder-cn', 'dmodel'),
    option('ustc', 'deepseek-flash'),
  ]

  it('derives provider and models from a valid key', () => {
    const c = coupledModelSelect(LIST, modelKeyOf({ provider: 'ustc', id: 'deepseek-flash' }))
    expect(c.provider).toBe('ustc')
    expect(c.models.map((m) => m.id)).toEqual(['deepseek-flash'])
    expect(c.effectiveKey).toBe('ustc\u0000deepseek-flash')
  })

  it('falls back to the first provider for an empty key', () => {
    const c = coupledModelSelect(LIST, '')
    expect(c.provider).toBe('qoder-cn')
    expect(c.models.map((m) => m.id)).toEqual(['qmodel', 'dmodel'])
    expect(c.effectiveKey).toBe('qoder-cn\u0000qmodel')
  })

  it('falls back to the first provider when the key names a gone provider', () => {
    // Catalog shrank or the draft predates a rename: an unknown provider must
    // not render an empty model menu.
    const c = coupledModelSelect(LIST, 'gone\u0000x')
    expect(c.provider).toBe('qoder-cn')
    expect(c.effectiveKey).toBe('qoder-cn\u0000qmodel')
  })

  it('resolves to a runnable key when the saved model left its provider', () => {
    // The provider still exists but the model id is stale: keep the provider,
    // land on its first model — never on a phantom option.
    const c = coupledModelSelect(LIST, 'qoder-cn\u0000gone')
    expect(c.provider).toBe('qoder-cn')
    expect(c.models.map((m) => m.id)).toEqual(['qmodel', 'dmodel'])
    expect(c.effectiveKey).toBe('qoder-cn\u0000qmodel')
  })

  it('returns empty states for an empty catalog', () => {
    const c = coupledModelSelect([], 'anything')
    expect(c).toEqual({ provider: '', models: [], effectiveKey: '' })
  })

  it('provider-change keys resolve to that provider alone', () => {
    // This is exactly what the provider <select> writes back on change:
    // provider + separator, no model — and the coupling resolves it.
    const c = coupledModelSelect(LIST, 'ustc\u0000')
    expect(c.provider).toBe('ustc')
    expect(c.effectiveKey).toBe('ustc\u0000deepseek-flash')
  })
})

describe('modelLabel / providerLabel (webui-style display names)', () => {
  it('prefers the catalog name over the provider/id pair', () => {
    expect(modelLabel({ provider: 'qoder-cn', id: 'qmodel_latest', name: 'Qwen3.7-Max · x0.5' }))
      .toBe('Qwen3.7-Max · x0.5')
  })

  it('falls back to provider/id when the host advertises no name', () => {
    expect(modelLabel({ provider: 'ustc', id: 'deepseek-flash' })).toBe('ustc/deepseek-flash')
  })

  it('derives the provider label from any member model advertising one', () => {
    const group = [
      { provider: 'qoder-cn', providerName: 'Qoder CN', id: 'a', name: 'A' },
      { provider: 'qoder-cn', id: 'b', name: 'B' },
    ]
    expect(providerLabel('qoder-cn', group)).toBe('Qoder CN')
  })

  it('falls back to the raw provider id when no member has a label', () => {
    const group = [{ provider: 'ustc', id: 'deepseek-flash' }]
    expect(providerLabel('ustc', group)).toBe('ustc')
  })
})
