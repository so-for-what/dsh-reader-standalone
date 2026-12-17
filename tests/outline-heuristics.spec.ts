/**
 * Tests for the auto-outline heuristics. Each case reproduces one way the old
 * implementation garbled a real paper: reversed row order (PDF y grows upward),
 * two columns joined into one "too long" line, superscript affiliation numbers
 * read as heading numbers, fake small caps deleted as subscripts, IEEE headings
 * that differ from the body only by font/size, equations and author lists, and
 * a title wrapped across lines. Fixtures are hand-written items, so no PDF file
 * is needed here — the host-side extraction is covered by outline.spec.ts.
 * @module dsh-reader/tests/outline-heuristics
 */

import { describe, expect, it } from 'vitest'
import {
  bodyStyle,
  collapseLetterSpacing,
  extractOutline,
  type OutlineItem,
  type OutlinePage,
} from '../src/core/outline.ts'

/** Build one text item; y is a PDF baseline (larger = higher on the page). */
function item(text: string, x: number, y: number, size: number, font = 'f1', width = text.length * size * 0.5): OutlineItem {
  return { str: text, x, y, width, size, font }
}

/** Build a page from an explicit item list. */
function page(items: OutlineItem[], width = 612, height = 792): OutlinePage {
  return { width, height, items }
}

/** A block of body lines at the given size, one per y step. */
function bodyLines(lines: string[], x: number, startY: number, size = 10, step = 11, font = 'f1'): OutlineItem[] {
  return lines.map((line, index) => item(line, x, startY - index * step, size, font))
}

/** Only the titles, in the order the panel would show them. */
function titles(pages: OutlinePage[]): string[] {
  return extractOutline(pages).map((row) => row.title)
}

describe('outline heuristics', () => {
  it('emits rows top-to-bottom, not reversed (PDF y grows upward)', () => {
    // "y" is a PDF baseline: 700 is nearer the top of the page than 400. Sorting
    // by ascending y (the old bug) listed "2 Method" above "1 Introduction" and
    // put "4 Zhejiang University" above "1 Ant Group".
    const pages = [page([
      item('1 Introduction', 54, 700, 14),
      item('2 Method', 54, 400, 14),
      ...bodyLines(['ordinary body line one', 'ordinary body line two', 'ordinary body line three'], 54, 660),
    ])]
    expect(titles(pages)).toEqual(['1 Introduction', '2 Method'])
  })

  it('keeps the two columns of a two-column page apart instead of joining them', () => {
    // A left-column body line sharing a baseline with the right-column heading is
    // exactly the bug that made "2 Preliminaries" vanish ("… reori- 2
    // Preliminaries and Notation" was too long to be a heading).
    const pages = [page([
      item('5 Experiments', 320, 640, 12),
      item('In tasks such as insertion and object reori-', 54, 640, 10),
      item('and the left column keeps going here', 54, 629, 10),
      item('We run eight manipulation tasks', 320, 629, 10),
      ...bodyLines(['left column prose continues', 'left column prose continues'], 54, 618),
    ])]
    const rows = titles(pages)
    expect(rows).toContain('5 Experiments')
    expect(rows.some((title) => title.includes('reori-'))).toBe(false)
  })

  it('rejects affiliation numbers that look like heading numbers', () => {
    const pages = [page([
      item('1 Ant Group', 282, 620, 10),
      item('4 Zhejiang University', 264, 590, 10),
      ...bodyLines(['ordinary body text on page one', 'and a second body line'], 64, 500),
    ])]
    // The "1" of each affiliation line is a 7pt superscript marker.
    pages[0].items[0] = item('1', 282, 620, 7)
    pages[0].items[1] = item('Ant Group', 286, 620, 10)
    pages[0].items[2] = item('4', 264, 590, 7)
    pages[0].items[3] = item('Zhejiang University', 268, 590, 10)
    expect(titles(pages)).toEqual([])
  })

  it('reads fake small caps as one heading instead of deleting the small letters', () => {
    // IEEE style: big capitals with the rest set smaller, all on one baseline
    // ("II. R" + "ELATED" + "W" + "ORK").
    const pages = [page([
      item('II. R', 54, 700, 10),
      item('ELATED', 82, 700, 8),
      item('W', 148, 700, 10),
      item('ORK', 160, 700, 8),
      ...bodyLines([
        'ordinary body text on this page',
        'more ordinary body text follows here',
        'and a third body line for weight',
        'plus a fourth body line as well',
      ], 54, 660),
    ])]
    const rows = extractOutline(pages)
    expect(rows.map((row) => row.title)).toEqual(['II. RELATED WORK'])
    expect(rows[0].level).toBe(1)
  })

  it('accepts headings that differ from the body only by font face', () => {
    const pages = [page([
      item('3 Method', 54, 700, 10, 'f7'),
      ...bodyLines(['ordinary body text one', 'ordinary body text two', 'ordinary body text three'], 54, 660, 10, 11, 'f1'),
    ])]
    expect(titles(pages)).toContain('3 Method')
  })

  it('rejects equations, author lists, captions and figure labels', () => {
    const pages = [page([
      item('Siyu Wu , Linjing You , Junjie Zhu', 64, 700, 12),
      item('L = E v a , o , τ a ϵ (1)', 64, 660, 10),
      item('Figure 3: Pixel–contact misalignment.', 64, 640, 10),
      item('Stage1 Stage2', 312, 620, 11.75),
      item('21 Tactile Sensors', 108, 600, 10.75),
      ...bodyLines(['ordinary body text on this page', 'and another body line here'], 54, 560),
    ])]
    expect(titles(pages)).toEqual([])
  })

  it('joins a heading the PDF wrapped onto the next line', () => {
    const pages = [page([
      item('Tactile-WAM: Touch-Aware World Action Model with Tactile Asymmetric', 54, 700, 14.25, 'f1', 504),
      item('Attention', 54, 682, 14.25, 'f1', 70),
      ...bodyLines([
        'ordinary body text line one fills the column nicely',
        'ordinary body text line two fills the column nicely',
        'ordinary body text line three fills the column too',
        'ordinary body text line four fills the column too',
        'ordinary body text line five fills the column too',
      ], 54, 640),
    ])]
    expect(titles(pages)).toEqual(['Tactile-WAM: Touch-Aware World Action Model with Tactile Asymmetric Attention'])
  })

  it('drops running headers repeated across pages', () => {
    const pages: OutlinePage[] = []
    for (let index = 0; index < 4; index += 1) {
      pages.push(page([
        item('IEEE TRANSACTIONS ON MECHATRONICS', 54, 760, 8),
        ...bodyLines(['body text on this page', 'more body text here'], 54, 700),
      ], 612, 792))
    }
    expect(titles(pages)).toEqual([])
  })

  it('infers numeric depth and appendix letters', () => {
    const pages = [page([
      item('2 Method', 54, 740, 14),
      item('2.1 Overview', 54, 720, 11),
      item('2.1.3 Details', 54, 700, 10.5),
      item('A Additional Results', 54, 660, 14),
      ...bodyLines(['ordinary body text one', 'ordinary body text two'], 54, 620),
    ])]
    const rows = extractOutline(pages)
    const level = (title: string): number | undefined => rows.find((row) => row.title === title)?.level
    expect(level('2 Method')).toBe(1)
    expect(level('2.1 Overview')).toBe(2)
    expect(level('2.1.3 Details')).toBe(3)
    expect(level('A Additional Results')).toBe(1)
  })

  it('reads the dominant body size and font', () => {
    const pages = [page([
      ...bodyLines(['aaaa', 'aaaa', 'aaaa'], 54, 700, 10, 11, 'f3'),
      item('A Title', 54, 640, 18, 'f9'),
    ])]
    const style = bodyStyle(pages)
    expect(style.size).toBe(10)
    expect(style.font).toBe('f3')
  })

  it('collapses letter spacing without touching real word breaks', () => {
    expect(collapseLetterSpacing('T ACTILE 3D G EOMETRY')).toBe('TACTILE 3D GEOMETRY')
    expect(collapseLetterSpacing('DESIGN AND SETUP')).toBe('DESIGN AND SETUP')
    expect(collapseLetterSpacing('II. R ELATED')).toBe('II. RELATED')
    expect(collapseLetterSpacing('A. P ROBLEM')).toBe('A. PROBLEM')
  })

  it('reads lettered subsections in a roman-numbered (IEEE) paper', () => {
    // "III. PROBLEM STATEMENT" establishes the numbering style; "C. Vision-
    // Tactile-Language-Action Models" is then a subsection even though it is
    // printed in exactly the body's size and font. The single letter "C" used
    // to be parsed as roman 100.
    const pages = [page([
      item('I. INTRODUCTION', 54, 740, 10),
      item('II. RELATED WORK', 54, 700, 10),
      item('A. Data Source', 54, 680, 10),
      // Right column: this fixture page is single-column, so keep the x on the
      // left margin — a right-column x here would be re-ordered by design.
      item('C. Vision-Tactile-Language-Action Models', 54, 660, 10),
      ...bodyLines([
        'ordinary body text one fills the column',
        'ordinary body text two fills the column',
        'ordinary body text three fills the column',
      ], 54, 640),
    ])]
    const rows = extractOutline(pages)
    const byTitle = (title: string): number | undefined => rows.find((row) => row.title === title)?.level
    expect(rows.map((row) => row.title)).toContain('A. Data Source')
    expect(byTitle('II. RELATED WORK')).toBe(1)
    expect(byTitle('A. Data Source')).toBe(2)
    expect(byTitle('C. Vision-Tactile-Language-Action Models')).toBe(2)
  })

  it('does not glue a following appendix heading onto the previous one', () => {
    // Two columns share baselines, so "A Related Work" (left column) sits right
    // under "Supplementary Material" (also left column). It is the next heading,
    // not a wrapped continuation of it — and a section marker or the appendix
    // convention ("A Title", no dot) always starts something new.
    const pages = [page([
      item('Supplementary Material', 110, 728, 12, 'f1', 380),
      item('A Related Work', 54, 714, 12, 'f1', 120),
      item('Tactile-WAM is built on the Wan2.2 diffusion', 320, 714, 10, 'f1', 238),
      ...bodyLines([
        'ordinary body text one fills the column',
        'ordinary body text two fills the column',
        'ordinary body text three fills the column',
      ], 54, 690),
    ])]
    expect(titles(pages)).toEqual(['Supplementary Material', 'A Related Work'])
  })

  it('returns nothing for a PDF with no headings', () => {
    const pages = [page(bodyLines(['just body text one', 'just body text two', 'just body text three'], 54, 700))]
    expect(titles(pages)).toEqual([])
  })
})
