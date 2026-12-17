/**
 * Selection geometry tests: the pure span-index math (node-safe) and the DOM
 * split across pages (jsdom: real Range/text layers with mocked rects). These
 * pin the cross-page highlight behavior: one geometry + quote per involved
 * page, middle pages selecting their whole layer.
 * @vitest-environment jsdom
 */

import { describe, expect, it } from 'vitest'
import {
  closestSpan,
  findTextMatches,
  geometryForSpanRange,
  pageIndexOf,
  rangeGeometryForLayer,
  rectMatches,
  splitSelection,
  type SpanLike,
} from '../src/client/components/selection-geometry.ts'

/** A minimal DOMRect-shaped mock (jsdom has no layout; we supply the pixels). */
function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left, top, width, height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as unknown as DOMRect
}

/** Build a span-shaped object with a fixed screen rect. */
function makeSpan(left: number, top: number, width: number, height: number, text: string): SpanLike {
  return { getBoundingClientRect: () => rect(left, top, width, height), textContent: text }
}

const PAGE_RECT = { left: 0, top: 0 }
const VIEWPORT = { width: 100, height: 100, scale: 2 }

describe('geometryForSpanRange (pure span-index math)', () => {
  it('computes quad points and rect for a full single-span selection', () => {
    const spans = [makeSpan(0, 0, 50, 10, 'hello ')]
    // PDF y flips: screen top=0 -> PDF bottom (viewport 100 - (10) = 90/2 = 45).
    const result = geometryForSpanRange(spans, 0, 0, 6, 0, 6, 6, PAGE_RECT, VIEWPORT)
    expect(result).not.toBeNull()
    if (result === null) return
    expect(result.quadpoints).toHaveLength(8)
    expect(result.rect[0]).toBeCloseTo(0)
    expect(result.rect[1]).toBeCloseTo(45)
    expect(result.rect[2]).toBeCloseTo(25)
    expect(result.rect[3]).toBeCloseTo(50)
    expect(result.quote).toBe('hello')
  })

  it('slices the first and last span by character offset', () => {
    const spans = [makeSpan(0, 0, 40, 10, 'Hello'), makeSpan(40, 0, 50, 10, ' world')]
    const result = geometryForSpanRange(spans, 0, 0, 5, 1, 4, 6, PAGE_RECT, VIEWPORT)
    expect(result).not.toBeNull()
    if (result === null) return
    expect(result.quadpoints).toHaveLength(16)
    expect(result.rect[0]).toBeCloseTo(0)
    // maxX reaches only the END of the partially-selected second span:
    // span2 x0=40 + 50*(4/6) of its width, divided by scale 2.
    expect(result.rect[2]).toBeCloseTo((40 + 50 * (4 / 6)) / 2)
    // quote joins span slices with spaces and collapses white-space runs
    expect(result.quote).toBe('Hello wor')
  })

  it('returns null for an out-of-range span index', () => {
    const spans = [makeSpan(0, 0, 10, 10, 'a')]
    expect(geometryForSpanRange(spans, 1, 0, 1, 1, 1, 1, PAGE_RECT, VIEWPORT)).toBeNull()
  })

  it('compares rects loosely for the same selection', () => {
    expect(rectMatches([1, 2, 30, 40], [1.5, 2.1, 29.9, 40.4])).toBe(true)
    expect(rectMatches([1, 2, 30, 40], [1, 2, 60, 40])).toBe(false)
  })
})

/** Append a page surface (slot > layer > spans) and return the layer. */
function appendPage(
  root: HTMLElement,
  page: number,
  words: Array<[string, number, number, number, number]>, // [text, left, top, width, height]
): HTMLElement {
  const slot = document.createElement('div')
  slot.setAttribute('data-page', String(page))
  const layer = document.createElement('div')
  layer.setAttribute('data-page', String(page))
  for (const [text, left, top, width, height] of words) {
    const span = document.createElement('span')
    span.textContent = text
    Object.defineProperty(span, 'getBoundingClientRect', { value: () => rect(left, top, width, height), configurable: true })
    layer.appendChild(span)
  }
  slot.appendChild(layer)
  root.appendChild(slot)
  return layer
}

describe('pageIndexOf / closestSpan', () => {
  it('reads the data-page of an ancestor', () => {
    document.body.innerHTML = ''
    const layer = appendPage(document.body, 3, [['x', 0, 0, 10, 10]])
    const span = layer.querySelector('span')!
    expect(pageIndexOf(span)).toBe(3)
    expect(pageIndexOf(layer)).toBe(3)
    expect(pageIndexOf(document.body)).toBeNull()
    expect(closestSpan(span, layer)).toBe(span)
    expect(closestSpan(layer, layer)).toBeNull()
  })
})

describe('splitSelection (cross-page)', () => {
  it('splits a cross-page selection into one geometry per page (middle page fully covered)', () => {
    document.body.innerHTML = ''
    const layer1 = appendPage(document.body, 1, [
      ['Alpha ', 0, 0, 30, 10],
      ['beta', 30, 0, 20, 10],
    ])
    const layer2 = appendPage(document.body, 2, [
      ['Gamma ', 0, 0, 30, 10],
      ['delta', 30, 0, 25, 10],
    ])
    const layer3 = appendPage(document.body, 3, [['Epsilon', 0, 0, 40, 10]])

    // Select "beta" on page 1 through "delta" on page 3 (pages 1..3).
    const range = document.createRange()
    range.setStart(layer1.querySelectorAll('span')[1].firstChild!, 0)
    range.setEnd(layer3.querySelector('span')!.firstChild!, 7)

    const layers = new Map([[1, layer1], [2, layer2], [3, layer3]])
    const result = splitSelection(
      range,
      (page) => layers.get(page),
      () => PAGE_RECT,
      () => VIEWPORT,
    )

    expect(result.map((geometry) => geometry.page)).toEqual([1, 2, 3])
    expect(result[0].quote).toBe('beta')
    expect(result[1].quote).toBe('Gamma delta')
    expect(result[2].quote).toBe('Epsilon')
    for (const geometry of result) {
      expect(geometry.quadpoints.length % 8).toBe(0)
      expect(geometry.rect[2]).toBeGreaterThan(geometry.rect[0])
      expect(geometry.rect[3]).toBeGreaterThan(geometry.rect[1])
    }
  })

  it('returns an empty list when the range has no data-page ancestor', () => {
    document.body.innerHTML = ''
    const detached = document.createElement('div')
    detached.textContent = 'hello world'
    document.body.appendChild(detached)
    const range = document.createRange()
    range.setStart(detached.firstChild!, 0)
    range.setEnd(detached.firstChild!, 5)
    expect(splitSelection(range, () => undefined, () => PAGE_RECT, () => VIEWPORT)).toEqual([])
  })

  it('collapses a single-page range into one geometry via rangeGeometryForLayer', () => {
    document.body.innerHTML = ''
    const layer = appendPage(document.body, 4, [['Focus', 0, 0, 30, 10]])
    const range = document.createRange()
    range.setStart(layer.querySelector('span')!.firstChild!, 0)
    range.setEnd(layer.querySelector('span')!.firstChild!, 3)
    const result = rangeGeometryForLayer(range, layer, PAGE_RECT, VIEWPORT)
    expect(result).not.toBeNull()
    if (result === null) return
    expect(result.quote).toBe('Foc')
  })
})

describe('findTextMatches', () => {
  it('finds every case-insensitive occurrence as a DOM range', () => {
    document.body.innerHTML = ''
    const root = document.createElement('div')
    const s1 = document.createElement('span'); s1.textContent = 'Tactile sensor '
    const s2 = document.createElement('span'); s2.textContent = 'is tactile.'
    root.append(s1, s2)
    document.body.appendChild(root)

    const matches = findTextMatches(root, 'tactile')
    expect(matches).toHaveLength(2)
    expect(matches[0].toString()).toBe('Tactile')
    expect(matches[1].toString()).toBe('tactile')
    // ranges live inside the root
    for (const range of matches) {
      expect(root.contains(range.startContainer)).toBe(true)
    }
  })

  it('returns no ranges for an absent / empty keyword', () => {
    document.body.innerHTML = ''
    const div = document.createElement('div')
    div.textContent = 'nothing here'
    document.body.appendChild(div)
    expect(findTextMatches(div, 'missing')).toHaveLength(0)
    expect(findTextMatches(div, '')).toHaveLength(0)
  })
})
