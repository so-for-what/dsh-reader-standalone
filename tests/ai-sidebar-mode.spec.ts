/**
 * AI panel layout-mode helpers tests: mode cycling, drawer preference parsing,
 * and the viewport-derived widths that keep the drawer usable on small screens.
 * @module dsh-reader/tests/ai-sidebar-mode
 */

import { describe, expect, it } from 'vitest'
import {
  AUTO_OPEN_MIN_VIEWPORT,
  drawerWidthFor,
  nextPanelMode,
  panelModeLabelKey,
  railWidthFor,
  readDrawerOpen,
} from '../src/client/ai-sidebar-mode.ts'

describe('AI panel layout modes', () => {
  it('cycles drawer → dialog → drawer', () => {
    expect(nextPanelMode('drawer')).toBe('dialog')
    expect(nextPanelMode('dialog')).toBe('drawer')
  })

  it('maps modes to their label keys', () => {
    expect(panelModeLabelKey('drawer')).toBe('ai.panelDrawer')
    expect(panelModeLabelKey('dialog')).toBe('ai.panelDialog')
  })

  it('parses the stored drawer-open preference', () => {
    expect(readDrawerOpen('1', false)).toBe(true)
    expect(readDrawerOpen('0', true)).toBe(false)
    expect(readDrawerOpen(null, true)).toBe(true)
    expect(readDrawerOpen(null, false)).toBe(false)
  })

  it('clamps drawer widths to the viewport (never covers the whole stage)', () => {
    // Narrow phone: 90% of the screen, capped below the full width.
    const narrow = drawerWidthFor(400)
    expect(narrow).toBe(360)
    // Desktop: proportional, clamped to a max.
    expect(drawerWidthFor(1600)).toBe(560)
    expect(drawerWidthFor(1200)).toBeLessThanOrEqual(520)
    expect(drawerWidthFor(400)).toBeLessThan(400)
  })

  it('resolves a thin rail for collapsed drawers', () => {
    expect(railWidthFor(1600)).toBe(34)
    expect(railWidthFor(700)).toBe(30)
  })

  it('exposes the auto-open viewport threshold', () => {
    expect(AUTO_OPEN_MIN_VIEWPORT).toBeGreaterThan(0)
  })
})
