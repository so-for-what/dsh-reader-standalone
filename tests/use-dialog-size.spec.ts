/**
 * Dialog sizing helpers (use-dialog-size): stored-size parsing/validation,
 * viewport clamping, and the localStorage round-trip. These back the
 * drag-to-move + drag-to-resize + fullscreen + remembered size & position
 * behavior of the reader's popup dialogs.
 * @vitest-environment jsdom
 */

import { describe, expect, it } from 'vitest'
import {
  clampPosition,
  clampSize,
  effectiveDialogSize,
  loadStoredPosition,
  loadStoredSize,
  readStoredPosition,
  readStoredSize,
  storePosition,
  storeSize,
} from '../src/client/use-dialog-size.ts'

describe('dialog size helpers', () => {
  it('parses a valid stored size and rejects garbage', () => {
    expect(readStoredSize('{"width":640,"height":480}')).toEqual({ width: 640, height: 480 })
    expect(readStoredSize(null)).toBeNull()
    expect(readStoredSize('')).toBeNull()
    expect(readStoredSize('nope')).toBeNull()
    expect(readStoredSize('42')).toBeNull()
    expect(readStoredSize('{"width":"x","height":480}')).toBeNull()
    // Below-minimum stored sizes are clamped up to the smallest usable size.
    expect(readStoredSize('{"width":-5,"height":10}')).toEqual({ width: 360, height: 360 })
  })

  it('clamps sizes to the viewport with a usable minimum', () => {
    expect(clampSize(600, 400, { width: 800, height: 600 })).toEqual({ width: 600, height: 400 })
    // Oversized / undersized values are clamped to (viewport - margin) / min.
    expect(clampSize(8000, 10, { width: 1000, height: 700 })).toEqual({ width: 984, height: 360 })
    expect(clampSize(20, 500, { width: 2000, height: 1000 })).toEqual({ width: 360, height: 500 })
  })

  it('renders the remembered size clamped to the live viewport, without losing it', () => {
    const remembered = { width: 1600, height: 1000 }
    // Same display at a larger scaling (or a smaller window): the dialog shrinks
    // to fit instead of overflowing off-screen.
    expect(effectiveDialogSize(remembered, { width: 1280, height: 800 })).toEqual({ width: 1264, height: 784 })
    // A roomier viewport restores the size the user actually chose, because the
    // stored preference itself is never overwritten by the clamp.
    expect(effectiveDialogSize(remembered, { width: 2560, height: 1440 })).toEqual(remembered)
    // No custom size → the CSS default keeps applying.
    expect(effectiveDialogSize(null, { width: 1280, height: 800 })).toBeNull()
    // A viewport smaller than the usable minimum still wins over the minimum.
    expect(effectiveDialogSize(remembered, { width: 300, height: 300 })).toEqual({ width: 284, height: 284 })
  })

  it('round-trips a stored size through localStorage', () => {
    window.localStorage.clear()
    expect(loadStoredSize('missing')).toBeNull()
    storeSize('key:size', { width: 700, height: 500 })
    expect(loadStoredSize('key:size')).toEqual({ width: 700, height: 500 })
  })
})

describe('dialog position helpers (header drag)', () => {
  it('parses a valid stored position and rejects garbage', () => {
    expect(readStoredPosition('{"x":120,"y":40}')).toEqual({ x: 120, y: 40 })
    expect(readStoredPosition(null)).toBeNull()
    expect(readStoredPosition('nope')).toBeNull()
    expect(readStoredPosition('{"x":"a","y":0}')).toBeNull()
  })

  it('clamps a top-left corner so the dialog stays reachable in the viewport', () => {
    // A small dialog (400x300) in a 1000x800 viewport keeps 8px inside when dragged to an edge.
    const size = { width: 400, height: 300 }
    expect(clampPosition(50, 50, size, { width: 1000, height: 800 })).toEqual({ x: 50, y: 50 })
    expect(clampPosition(-999, -999, size, { width: 1000, height: 800 })).toEqual({ x: 8 - 400 + 8, y: 8 - 300 + 8 })
    expect(clampPosition(9999, 9999, size, { width: 1000, height: 800 })).toEqual({ x: 1000 - 8, y: 800 - 8 })
  })

  it('round-trips a stored position through localStorage', () => {
    window.localStorage.clear()
    expect(loadStoredPosition('missing')).toBeNull()
    storePosition('key:size\u0000pos', { x: 300, y: 200 })
    expect(loadStoredPosition('key:size\u0000pos')).toEqual({ x: 300, y: 200 })
  })
})
