/**
 * Library-tree width policy: stored-intent validation and render-time
 * viewport clamping. These back the reader's resizable left column, which must
 * stay proportional across devices with different display scaling (a stored
 * pixel width means different things at 100% and 125%).
 * @vitest-environment jsdom
 */

import { describe, expect, it } from 'vitest'
import {
  TREE_DEFAULT,
  TREE_MAX,
  TREE_MIN,
  clampTreeWidth,
  readStoredTreeWidth,
  treeWidthCeiling,
} from '../src/client/tree-width.ts'

describe('tree width: stored intent', () => {
  it('accepts an in-range width and falls back to the default otherwise', () => {
    expect(readStoredTreeWidth('320')).toBe(320)
    expect(readStoredTreeWidth(null)).toBe(TREE_DEFAULT)
    expect(readStoredTreeWidth('')).toBe(TREE_DEFAULT)
    expect(readStoredTreeWidth('nope')).toBe(TREE_DEFAULT)
    expect(readStoredTreeWidth('NaN')).toBe(TREE_DEFAULT)
  })

  it('clamps an out-of-range or hostile stored width into the intent range', () => {
    expect(readStoredTreeWidth('50')).toBe(TREE_MIN)
    expect(readStoredTreeWidth('9999')).toBe(TREE_MAX)
    expect(readStoredTreeWidth('-400')).toBe(TREE_MIN)
  })
})

describe('tree width: viewport clamping', () => {
  it('keeps the ceiling proportional on narrow viewports', () => {
    expect(treeWidthCeiling(1920)).toBe(TREE_MAX)
    expect(treeWidthCeiling(800)).toBe(336)
    expect(treeWidthCeiling(400)).toBe(TREE_MIN)
    // Unknown / non-positive viewport → the absolute maximum, never NaN.
    expect(treeWidthCeiling(Number.NaN)).toBe(TREE_MAX)
    expect(treeWidthCeiling(0)).toBe(TREE_MAX)
  })

  it('narrows the stored width to the viewport and restores it on a roomier one', () => {
    // Same preference, three displays: 100% wide screen, 125% laptop, tiny window.
    expect(clampTreeWidth(520, 1920)).toBe(520)
    expect(clampTreeWidth(520, 800)).toBe(336)
    expect(clampTreeWidth(520, 400)).toBe(TREE_MIN)
    expect(clampTreeWidth(260, 1920)).toBe(260)
    expect(clampTreeWidth(Number.NaN, 800)).toBe(260)
  })
})
