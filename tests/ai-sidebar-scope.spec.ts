/**
 * Regression tests for the AI sidebar scope handling. `isSelectionLimited` is
 * the single source of truth shared by the run paths and the run-button
 * gating: the only mode+scope pairs that may require an in-page selection are
 * 'translate' and anything scoped to 'selection'.
 *
 * `resolveSingleShotScope` additionally pins the SINGLE-SHOT run path
 * (translate / template), which used to hardcode a 'selection' reliance and so
 * turned a 全文 (full) template ask into 先划选页面文字 even though the PDF had a
 * text layer.
 */
import { describe, expect, it } from 'vitest'
import { isSelectionLimited, resolveSingleShotScope, type SingleShotTab } from '../src/client/components/AiSidebar.tsx'

describe('isSelectionLimited', () => {
  it('requires selection for translate (any scope shape) and selection-scope modes', () => {
    expect(isSelectionLimited('translate', 'full')).toBe(true)
    expect(isSelectionLimited('translate', 'selection')).toBe(true)
    expect(isSelectionLimited('elaborate', 'selection')).toBe(true)
    expect(isSelectionLimited('question', 'selection')).toBe(true)
    expect(isSelectionLimited('template', 'selection')).toBe(true)
  })

  it('does not require selection for full / page / range scopes — the bug under test', () => {
    // A 全文 deep-read (blank question) used to be forced to 'selection' and
    // then rejected with 先划选页面文字 even though the PDF had a text layer.
    expect(isSelectionLimited('elaborate', 'full')).toBe(false)
    expect(isSelectionLimited('elaborate', 'page')).toBe(false)
    expect(isSelectionLimited('elaborate', 'range')).toBe(false)
    expect(isSelectionLimited('question', 'full')).toBe(false)
    expect(isSelectionLimited('question', 'page')).toBe(false)
    expect(isSelectionLimited('question', 'range')).toBe(false)
    expect(isSelectionLimited('template', 'full')).toBe(false)
  })
})

describe('resolveSingleShotScope (the run path must honor the user scope)', () => {
  const cases: Array<{ tab: SingleShotTab; scope: 'selection' | 'page' | 'range' | 'full'; expectsSelection: boolean; keepsScope: boolean }> = [
    { tab: 'translate', scope: 'selection', expectsSelection: true, keepsScope: true },
    { tab: 'template', scope: 'selection', expectsSelection: true, keepsScope: true },
    { tab: 'template', scope: 'page', expectsSelection: false, keepsScope: true },
    { tab: 'template', scope: 'range', expectsSelection: false, keepsScope: true },
    { tab: 'template', scope: 'full', expectsSelection: false, keepsScope: true },
  ]

  it.each(cases)('$tab over $scope → selection-bound=$expectsSelection, keeps scope=$keepsScope', ({ tab, scope, expectsSelection, keepsScope }) => {
    const { effectiveScope, reliesOnSelection } = resolveSingleShotScope(tab, scope)
    expect(reliesOnSelection).toBe(expectsSelection)
    if (keepsScope) expect(effectiveScope).toBe(scope)
  })
})
