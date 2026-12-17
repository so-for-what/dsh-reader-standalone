/**
 * Auto-outline heuristics (pure): turn a PDF's text items (position, size and
 * font as pdf.js reports them) into section-heading rows.
 *
 * Papers exported without bookmarks need this, and the obvious implementation
 * (bucket items by baseline, keep the large ones) gets real papers wrong in
 * several independent ways. Each rule below exists because of one of them, and
 * dropping it brings back a symptom the user reported:
 *
 * 1. **Reading order.** PDF `y` grows *upwards*, so sorting by ascending `y`
 *    walks a page bottom-to-top and reverses its headings ("4 Zhejiang
 *    University" listed above "1 Ant Group"). Pages are emitted top-down and —
 *    on a two-column page — left column first, then right column, so the two
 *    columns are not interleaved.
 * 2. **Columns.** A baseline knows nothing about columns: a left-column line and
 *    whatever right-column line shares its `y` get concatenated ("In tasks such
 *    as insertion and object reori- 2 Preliminaries and Notation") and the
 *    heading is then dropped as "too long" — which is how "1 Introduction" and
 *    "2 Preliminaries" vanished. Runs separated by a wide gap that straddles
 *    the page's middle are split back into separate lines.
 * 3. **Fake small caps.** IEEE-style headings are printed as a big capital
 *    followed by a smaller rest ("II. R" + "ELATED" at 8pt). Treating the
 *    smaller runs as sub/superscripts deletes half the heading, so the line's
 *    size is the largest size that carries a real share of the characters
 *    (a lone oversized glyph in a formula therefore cannot inflate it), and the
 *    letter spacing is collapsed back into words.
 * 4. **Superscripts.** "1 Ant Group" is indistinguishable from "1 Introduction"
 *    to a regex, but its "1" is a 7pt affiliation marker. A heading number must
 *    be printed at the heading's own size, so the marker is compared against
 *    the line — that alone removes the affiliation block and table-of-contents
 *    debris.
 *
 * On top of those, running headers (text repeated on many pages), captions,
 * equations, author lists, figure labels, mid-sentence body lines and arXiv
 * side stamps are rejected, and headings the PDF broke across lines are
 * re-joined.
 *
 * Everything here is a pure function over plain data — no Node or DOM APIs — so
 * every rule is unit-testable from hand-written fixtures.
 * @module dsh-reader/core/outline
 */

import type { AutoOutlineRow } from './types.ts'

/** One text item, already reduced to the fields the heuristics need. */
export interface OutlineItem {
  /** The item's text (untrimmed; empties are ignored). */
  str: string
  /** Left edge. */
  x: number
  /** Baseline in PDF space: larger means higher on the page. */
  y: number
  /** Rendered width (0 when the font provides no metrics). */
  width: number
  /** Effective font size (> 0 for printable text). */
  size: number
  /** Font face id, e.g. "f3" ('' when unavailable). */
  font: string
}

/** One page's text items plus its box. */
export interface OutlinePage {
  width: number
  height: number
  items: OutlineItem[]
}

/**
 * Longest heading text kept. Generous on purpose: a re-joined two-line paper
 * title ("STAR: Sparse Tactile Representation Learning in Vision–Tactile–
 * Language–Action Models for Dexterous Manipulation" is 111 characters) is one
 * heading, while a merged body paragraph would be far longer than this.
 */
const MAX_HEADING_CHARS = 140
/** Longest heading in words; body sentences are longer. */
const MAX_HEADING_WORDS = 18
/** Text smaller than this share of the body size is a figure/table label. */
const FIGURE_TEXT_RATIO = 0.85
/** A heading this much larger than the body stands out on size alone. */
const LARGE_HEADING_RATIO = 1.15
/** Numbered headings may be body-sized but not smaller. */
const NUMBERED_MIN_RATIO = 0.98
/** Share of capitals that marks an all-caps (small-caps) heading. */
const ALL_CAPS_SHARE = 0.6
/** Text repeated on at least this many pages is a running header. */
const RUNNING_HEADER_PAGES = 3
/** Hard cap on headings reported per page. */
const MAX_ROWS_PER_PAGE = 12
/**
 * A size must carry at least this share of a line's characters to define it.
 * Deliberately low: in fake small caps the big capitals are only ~30% of the
 * characters ("II. E" + "MBODIED" + "R" + "OBOTS"), while a genuine superscript
 * is one or two lone characters and stays below the threshold.
 */
const SIZE_SHARE = 0.15
/** Letters must make up this share of the non-space characters. */
const MIN_LETTER_SHARE = 0.6
/** A wrapped heading fills at least this share of the page width. */
const WRAP_WIDTH_SHARE = 0.45
/** Text this much larger than the body is set as a title (its lines wrap). */
const TITLE_SIZE_RATIO = 1.35
/**
 * Level marker for a heading without a number: its depth comes from the
 * document's size tiers, not from a fixed ratio. A 12pt "References" and an
 * 11pt "Experimental Setup" are one tier apart, so References is a chapter and
 * Experimental Setup a subsection — regardless of what ratio they each are to
 * the body size.
 */
const UNNUMBERED = 0
/** Highest integer accepted as a chapter number (bigger = figure annotation). */
const MAX_SECTION_NUMBER = 20

/** The document's body style plus the numbering convention it follows. */
interface BodyStyle {
  /** Dominant body font size. */
  size: number
  /** Dominant body font face. */
  font: string
  /** Whether any chapter is numbered with roman numerals (I, II, III …). */
  romanChapters?: boolean
}

/** A visual line, already cut into a single column where columns exist. */
interface Line {
  /** 1-based page number. */
  page: number
  /** Baseline (larger = higher on the page). */
  y: number
  /** Left and right edges of the text. */
  x0: number
  x1: number
  /** Typographic size of the line (see rule 3 in the module doc). */
  size: number
  /** Dominant font face, weighted by character count. */
  font: string
  /** Heading-candidate text with letter spacing collapsed. */
  text: string
  /** Items in left-to-right order (the first one prints the marker). */
  items: OutlineItem[]
  /** Which column the line belongs to on a two-column page. */
  column: 'left' | 'right' | 'full'
}

/** A leading heading marker ("3", "2.1", "IV.", "A."). */
interface HeadingMarker {
  kind: 'numeric' | 'roman' | 'letter'
  /** The marker itself, dots included ("1", "2.3", "IV", "A."). */
  token: string
  /** Font size the marker was printed at. */
  size: number
  /** Heading text after the marker. */
  rest: string
}

/** Section words that head a section without a number ("References"). */
const SECTION_WORD = /^(?:abstract|introduction|related work|background|motivation|method|methods|methodology|approach|experiments?|experimental setup|results?|evaluation|discussion|ablation study|limitations?|conclusions?|future work|references?|bibliography|acknowledge?ments?|appendix|supplementary material)/i

/** Abbreviations whose trailing period does not end a sentence. */
const ABBREVIATION = /(?:^|[\s(])(?:al|etc|vs|cf|e\.g|i\.e|fig|figs|eq|eqs|sec|ref|refs|no|vol|pp|ch|tab|dr|prof|approx)\.$/i

/** URLs, e-mail addresses and arXiv side stamps are never headings. */
const LOOKS_LIKE_METADATA = /(?:https?:\/\/|www\.|\barxiv:|\bdoi:|\b[\w.+-]+@[\w-]+\.)/i

/** Equation tags ("(12)") close a formula line, not a heading. */
const ENDS_WITH_EQUATION_TAG = /\(\d{1,3}\)\s*$/

/** Figure sub-panel labels: "(c) RealMan RM75", "(a) Sharpa Wave". */
const LOOKS_LIKE_PANEL_LABEL = /^[([][a-zA-Z0-9]{1,2}[)\]]/

/** A comma-separated name ("Siyu Wu", "Huang Kaixiang"). */
const NAME_PART = /^\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*){0,2}$/u

/** Font ids are per-page resource names ("g_d3_f5"); compare the face suffix. */
function faceKey(font: string): string {
  return font.replace(/^g_d\d+_/, '')
}

/** Word count, ignoring tokens without any letter or digit. */
function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length
}

/** Share of letters that are capitals (letter-spaced small caps score high). */
function capitalShare(text: string): number {
  const letters = text.replace(/[^A-Za-z]/g, '')
  if (letters.length === 0) return 0
  return letters.replace(/[^A-Z]/g, '').length / letters.length
}

/** Share of non-space characters that are letters (formulas score low). */
function letterShare(text: string): number {
  const tight = text.replace(/\s+/g, '')
  if (tight === '') return 0
  return (tight.match(/\p{L}/gu) ?? []).length / tight.length
}

/** Whether the text carries a sentence break (". " not from an abbreviation). */
function hasSentenceBreak(text: string): boolean {
  const pattern = /\.\s/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (!ABBREVIATION.test(text.slice(0, match.index + 1))) return true
  }
  return false
}

/** Running prose ends with soft punctuation or a hyphen (a break, not a heading). */
function endsLikeSentence(text: string): boolean {
  return /[,;:\u3001\uff0c\uff1b\uff1a-]$/.test(text.trim())
}

/** Captions ("Figure 1:", "Table 7 ") are never headings. */
function looksLikeCaption(text: string): boolean {
  return /^(?:fig(?:ure)?|tab(?:le)?|alg(?:orithm)?|listing|eq(?:uation)?)\.?\s*[\dIVX]/i.test(text)
}

/**
 * An author list: comma-separated capitalized names. Two parts are enough
 * because the column cut can leave only the tail of a long author line, and a
 * heading never reads "Siyu Wu , Linjing You" — its parts would contain a
 * lowercase function word.
 */
function looksLikeAuthorList(text: string): boolean {
  const parts = text.split(',').map((part) => part.trim()).filter((part) => part !== '')
  if (parts.length < 2) return false
  const named = parts.filter((part) => NAME_PART.test(part.replace(/[\d*†‡∗§¶]+/g, ' ').replace(/\s+/g, ' ').trim())).length
  return named >= Math.ceil(parts.length * 0.8)
}

/**
 * Collapse letter-spacing artefacts of small-caps headings: a lone capital
 * followed by an all-capital word is one word ("R ELATED" → "RELATED",
 * "T ACTILE 3D G EOMETRY" → "TACTILE 3D GEOMETRY"). Real word breaks
 * ("DESIGN AND SETUP") and numbered labels ("I.", "A.") stay untouched,
 * because those tokens are longer than one character.
 */
export function collapseLetterSpacing(text: string): string {
  const tokens = text.split(' ').filter((token) => token !== '')
  const out: string[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    const next = tokens[index + 1]
    if (/^[A-Z]$/.test(token) && next !== undefined && /^[A-Z]{2}/.test(next)) {
      tokens[index + 1] = token + next
      continue
    }
    out.push(token)
  }
  return out.join(' ')
}

/** Dominant value of `pick(item)` weighted by each item's character count. */
function dominant<T>(items: OutlineItem[], pick: (item: OutlineItem) => T): T | undefined {
  const weights = new Map<T, number>()
  for (const item of items) {
    const key = pick(item)
    weights.set(key, (weights.get(key) ?? 0) + (item.str.trim().length || 1))
  }
  let best: T | undefined
  let bestWeight = -1
  for (const [key, weight] of weights) {
    if (weight > bestWeight) {
      best = key
      bestWeight = weight
    }
  }
  return best
}

/**
 * The line's typographic size: the largest item size that carries a real share
 * of the line's characters. Fake small caps keep their big capital (40% of
 * "II. R ELATED"), while a single oversized glyph inside a formula (one
 * character out of fifty) cannot inflate the line into a "heading".
 */
function typographicSize(items: OutlineItem[]): number {
  const weights = new Map<number, number>()
  let total = 0
  for (const item of items) {
    const chars = item.str.trim().length || 1
    weights.set(item.size, (weights.get(item.size) ?? 0) + chars)
    total += chars
  }
  let size = 0
  for (const [value, weight] of weights) {
    if (weight < total * SIZE_SHARE) continue
    if (value > size) size = value
  }
  if (size > 0) return size
  // Every size is a minority (e.g. few characters): fall back to the largest.
  let largest = 0
  for (const value of weights.keys()) largest = Math.max(largest, value)
  return largest
}

/** The document's dominant body size and font face, weighted by characters. */
export function bodyStyle(pages: OutlinePage[]): BodyStyle {
  const sizes = new Map<number, number>()
  const fonts = new Map<string, number>()
  for (const page of pages) {
    for (const item of page.items) {
      const chars = item.str.trim().length
      if (chars === 0 || item.size <= 0) continue
      sizes.set(item.size, (sizes.get(item.size) ?? 0) + chars)
      const face = faceKey(item.font)
      if (face !== '') fonts.set(face, (fonts.get(face) ?? 0) + chars)
    }
  }
  let size = 0
  let bestSize = -1
  for (const [value, weight] of sizes) {
    if (value >= 4 && weight > bestSize) {
      bestSize = weight
      size = value
    }
  }
  let font = ''
  let bestFont = -1
  for (const [value, weight] of fonts) {
    if (weight > bestFont) {
      bestFont = weight
      font = value
    }
  }
  return { size, font, romanChapters: usesRomanChapters(pages) }
}

/** Whether the document numbers its chapters with roman numerals (I, II, …). */
function usesRomanChapters(pages: OutlinePage[]): boolean {
  for (const page of pages) {
    const text = page.items.map((item) => item.str.trim()).join(' ')
    if (/(?:^|\s)(?:I|II|III|IV|V|VI|VII|VIII|IX|X)\.\s+\p{Lu}/u.test(text)) return true
  }
  return false
}

/** Group one page's items into baseline clusters, top-down (PDF y descending). */
function clusterLines(items: OutlineItem[], tolerance: number): Array<{ y: number; items: OutlineItem[] }> {
  const sorted = [...items].sort((left, right) => right.y - left.y)
  const clusters: Array<{ y: number; items: OutlineItem[] }> = []
  for (const item of sorted) {
    const last = clusters[clusters.length - 1]
    if (last !== undefined && Math.abs(last.y - item.y) <= tolerance) {
      last.items.push(item)
      continue
    }
    clusters.push({ y: item.y, items: [item] })
  }
  return clusters
}

/**
 * Cut one baseline cluster into per-column runs. What separates two columns is
 * not an absolutely wide gap — an IEEE gutter is only ~14pt — but a gap that is
 * wide *relative to the type size around it* and that sits near the page's
 * middle. Word spacing (2–4pt at 10pt type) never qualifies, so justified text
 * and centred titles stay whole.
 */
function splitAtColumns(items: OutlineItem[], pageWidth: number): OutlineItem[][] {
  const sorted = [...items].sort((left, right) => left.x - right.x)
  const size = typographicSize(sorted)
  const minGap = Math.max(6, size * 1.2)
  const low = pageWidth * 0.3
  const high = pageWidth * 0.7
  const runs: OutlineItem[][] = []
  let current: OutlineItem[] = []
  let previousEnd = Number.NEGATIVE_INFINITY
  for (const item of sorted) {
    if (current.length > 0) {
      const gap = item.x - previousEnd
      const middle = previousEnd + gap / 2
      if (gap >= minGap && middle >= low && middle <= high) {
        runs.push(current)
        current = []
      }
    }
    current.push(item)
    previousEnd = item.width > 0 ? item.x + item.width : item.x
  }
  if (current.length > 0) runs.push(current)
  return runs
}

/**
 * Which column a line occupies. Rows wider than the middle band are full-width
 * (titles, wide tables, figure captions) and act as band separators.
 */
function columnOf(line: Line, pageWidth: number): Line['column'] {
  if (line.x1 <= pageWidth * 0.55) return 'left'
  if (line.x0 >= pageWidth * 0.45) return 'right'
  return 'full'
}

/** Build the judged `Line` view of one run of items, or null when it is empty. */
function toLine(run: OutlineItem[], page: number, y: number): Line | null {
  const items = run
    .filter((item) => item.str.trim() !== '')
    .sort((left, right) => left.x - right.x)
  if (items.length === 0) return null
  const size = typographicSize(items)
  if (size <= 0) return null
  const font = dominant(items, (item) => faceKey(item.font)) ?? ''
  const joined = items.map((item) => item.str.trim()).join(' ').replace(/\s+/g, ' ')
  const text = collapseLetterSpacing(joined)
  if (text === '') return null
  let x0 = Number.POSITIVE_INFINITY
  let x1 = Number.NEGATIVE_INFINITY
  for (const item of items) {
    x0 = Math.min(x0, item.x)
    x1 = Math.max(x1, item.width > 0 ? item.x + item.width : item.x)
  }
  return { page, y, x0, x1, size, font, text, items, column: 'full' }
}

/**
 * Put one page's lines in reading order. Full-width lines (titles, wide tables,
 * captions) split the page into bands; each band reads left column top-down and
 * then right column top-down. A page without columns and without a single
 * full-width line keeps plain top-down order.
 */
function orderPage(lines: Line[], pageWidth: number): Line[] {
  const classified = lines.map((line): Line => ({ ...line, column: columnOf(line, pageWidth) }))
  const byY = (left: Line, right: Line): number => right.y - left.y
  const hasColumns = classified.some((line) => line.column !== 'full')
  if (!hasColumns) return [...classified].sort(byY)
  const ordered: Line[] = []
  let band: Line[] = []
  const flush = (): void => {
    if (band.length === 0) return
    ordered.push(
      ...band.filter((line) => line.column === 'left').sort(byY),
      ...band.filter((line) => line.column === 'right').sort(byY),
    )
    band = []
  }
  for (const line of [...classified].sort(byY)) {
    if (line.column === 'full') {
      flush()
      ordered.push(line)
      continue
    }
    band.push(line)
  }
  flush()
  return ordered
}

/**
 * The unnumbered appendix convention: a lone capital, a space, then a title
 * ("A Related Work", "B Model Details"). No dot, so `leadingMarker` does not see
 * it — but it is a heading, and a heading that follows another heading is never
 * that heading's continuation.
 */
function looksLikeUnnumberedAppendixHeading(text: string): boolean {
  if (!/^[A-Z]\s+\p{Lu}/u.test(text)) return false
  const rest = text.slice(2)
  if (wordCount(rest) > 8) return false
  return !hasSentenceBreak(rest) && !endsLikeSentence(rest)
}

/** Parse a leading heading marker together with the size it was printed at. */
function leadingMarker(line: Line): HeadingMarker | null {
  const numeric = /^(\d{1,2}(?:\.\d{1,2}){0,3})\.?\s+(\S.*)$/.exec(line.text)
  // Roman numerals before letters, but only real multi-character numerals or the
  // unambiguous single ones: "C" alone is subsection C in IEEE ("C. Vision-
  // Tactile-Language-Action Models"), not chapter 100.
  const roman = /^(II|III|IV|VI|VII|VIII|IX|XI|XII|XIII|XIV|XV|XVI|X|V|I)\.\s+(\S.*)$/.exec(line.text)
  const letter = /^([A-Z])\.\s+(\S.*)$/.exec(line.text)
  let kind: HeadingMarker['kind']
  let token: string
  let rest: string
  if (numeric !== null) {
    kind = 'numeric'
    token = numeric[1]
    rest = numeric[2]
  } else if (roman !== null) {
    kind = 'roman'
    token = roman[1]
    rest = roman[2]
  } else if (letter !== null) {
    // "A. Subsection" only: a bare "A Word" is far too common in prose.
    kind = 'letter'
    token = `${letter[1]}.`
    rest = letter[2]
  } else {
    return null
  }
  // A heading's body starts with a word, never with punctuation: this is what
  // keeps bibliography debris ("P. (ed.), Proceedings of …") out.
  if (!/^[\p{Lu}\p{N}]/u.test(rest)) return null
  const first = line.items[0]
  return { kind, token, size: first?.size ?? line.size, rest }
}

/**
 * Does the heading body carry at least one real word? "Stage1" does not count:
 * figure panel labels are word+digit compounds, while every real heading has a
 * plain word in it.
 */
function hasRealWord(text: string): boolean {
  return /(?<![\p{L}\p{N}])\p{L}{3,}(?![\p{N}])/u.test(text)
}

/**
 * Figure-panel / table-header debris that survives the column cut. Only two
 * shapes are rejected here, because everything else is judged per line by
 * `headingLevel`:
 *
 * - an author line ("Siyu Wu , Linjing You"), which is a list of names;
 * - a label row with no prose word at all ("Stage1 Stage2", "26 Data Sources
 *   21 Tactile Sensors").
 *
 * A numbered heading and an all-caps heading both pass: the numbered marker is
 * recognized first, and small caps are a real heading style.
 */
function looksLikeLabelRow(line: Line): boolean {
  const text = line.text
  if (leadingMarker(line) !== null) return false
  const tokens = text.split(/\s+/).filter((token) => token !== '' && token !== ',')
  if (tokens.length < 2) return false
  if (looksLikeAuthorList(text)) return true
  // An all-caps row is a heading set in small caps, not a figure label.
  const letters = text.replace(/[^A-Za-z]/g, '')
  if (letters.length >= 6 && capitalShare(text) >= ALL_CAPS_SHARE) return false
  const prose = tokens.filter((token) => /^\p{Ll}{4,}$|^\p{Lu}\p{Ll}{3,}$/u.test(token)).length
  if (prose > 0) return false
  // No prose word at all: labels, digits and capitalized short tokens. Such a
  // row starting with a number is a table/figure annotation ("21 Tactile
  // Sensors"), never a numbered heading (whose marker was handled above).
  if (/^[\p{N}]/u.test(text)) return true
  return tokens.every((token) => /^[\p{Lu}\p{Ll}\p{N}][\p{L}\p{N}.'\-–/]{0,14}$/u.test(token))
}

/**
 * Heading level of a line, or null when it is not a heading. Level 1 is a
 * chapter, 2 a subsection, and so on (numeric depth, roman = chapter,
 * lettered = appendix chapter).
 */
function headingLevel(line: Line, marker: HeadingMarker | null, body: BodyStyle): number | null {
  const text = line.text
  if (text.length < 3 || text.length > MAX_HEADING_CHARS) return null
  if (looksLikeCaption(text)) return null
  if (LOOKS_LIKE_METADATA.test(text)) return null
  if (ENDS_WITH_EQUATION_TAG.test(text)) return null
  if (LOOKS_LIKE_PANEL_LABEL.test(text)) return null
  if (looksLikeAuthorList(text)) return null
  // The marker is stripped before the sentence test on purpose: "I. INTRODUCTION"
  // contains a ". " that is a numbering separator, not a sentence break.
  const headingBody = marker !== null ? marker.rest : text
  if (hasSentenceBreak(headingBody)) return null
  // `endsLikeSentence` exists to reject a body line cut mid-word by the column
  // edge ("… the conse-"). Inside a column the last word may legitimately be
  // hyphenated ("Vision-Tactile-Language-Action Models"), and a numbered heading
  // is unambiguous anyway, so the check only applies to unnumbered text.
  if (marker === null && endsLikeSentence(headingBody)) return null
  if (letterShare(headingBody) < MIN_LETTER_SHARE) return null
  if (body.size > 0 && line.size < body.size * FIGURE_TEXT_RATIO) return null
  const words = wordCount(headingBody)
  if (words < 1 || words > MAX_HEADING_WORDS) return null

  if (marker !== null) {
    // A heading number is printed at the heading's own size; an affiliation
    // marker is a superscript ("1 Ant Group") and fails this.
    if (marker.size < line.size * 0.9) return null
    if (body.size > 0 && line.size < body.size * NUMBERED_MIN_RATIO) return null
    // Formula debris such as "1 X X" carries no real word.
    if (!hasRealWord(headingBody)) return null
    // A number glued to running text ("24 actions and executes 8 actions")
    // differs from the body in nothing else, so require a real signal.
    // A headed number only counts when the row differs from the body somehow.
    // Lettered subsections are the one case where nothing has to differ: IEEE
    // prints "C. Vision-Tactile-Language-Action Models" in exactly the body's
    // size and font, so the numbering style itself is the evidence — a document
    // that numbers its chapters I, II, III … and writes "C." at a line start has
    // an outlined structure, while "A. Smith" in a bibliography does not (its
    // document has no roman chapters).
    const letteredInRomanDoc = marker.kind === 'letter' && body.romanChapters === true
    const distinguishable = (body.size > 0 && line.size >= body.size * 1.02)
      || (body.font !== '' && line.font !== body.font)
      || capitalShare(headingBody) >= ALL_CAPS_SHARE
      || letteredInRomanDoc
    if (!distinguishable) return null
    if (marker.kind === 'numeric') {
      // Papers number chapters in the single/low tens; a bigger integer is a
      // figure or table annotation that happens to lead the row.
      const head = Number(marker.token.split('.')[0])
      if (!Number.isFinite(head) || head > MAX_SECTION_NUMBER) return null
      return Math.min(marker.token.split('.').length, 4)
    }
    // Roman numerals head chapters (I, II, …). A lettered marker is a
    // subsection of one — IEEE writes "A. Data Source", and so does every
    // appendix, which is why letters nest under the preceding chapter.
    return marker.kind === 'roman' ? 1 : 2
  }

  const larger = body.size > 0 && line.size >= body.size * LARGE_HEADING_RATIO
  const sectionWord = SECTION_WORD.test(text) && words <= 6
  if (!larger && !sectionWord) return null
  // Section words without a number (and not stand-out large) must still be set
  // off from the body, otherwise every mention of "Results" would qualify.
  if (!larger && body.size > 0 && line.size < body.size * 1.05) return null
  // "References", "Appendix", "Acknowledgments" are always structure at the top
  // level — they never nest under a chapter, whatever size they were set at.
  if (SECTION_WORD.test(text) && /^(?:references?|bibliography|appendix|acknowledge?ments?|supplementary material|abstract|参考文献)/i.test(text)) {
    return 1
  }
  // Any other unnumbered heading has no depth of its own, so its level comes
  // from the document's own size tiers afterwards (see assignTierLevels).
  return UNNUMBERED
}

/**
 * Re-join a heading the PDF wrapped onto a second line ("… Tactile Asymmetric"
 * + "Attention", or a centred two-line paper title). Either the first line
 * fills most of the width, or it is printed at title size — a centred short
 * title line satisfies only the latter. Both lines must share the size, sit on
 * consecutive baselines and carry no closing punctuation, which two unrelated
 * headings never do.
 */
function joinWrapped(previous: Line, next: Line, pageWidth: number, bodySize: number): Line | null {
  const gap = previous.y - next.y
  if (previous.page !== next.page) return null
  // A continuation line never opens with a section marker: "A Related Work"
  // printed right under "Supplementary Material" is the *next* heading, not the
  // rest of this one. Without this guard the two are glued together and the
  // merged text then fails every heading test, silently losing both.
  if (leadingMarker(next) !== null || looksLikeUnnumberedAppendixHeading(next.text)) return null
  // Wrapped text stays in its own column. Two different columns share baselines
  // (the left column's heading sits beside the right column's first body line),
  // so a "next line" from the other column is never a continuation.
  if (previous.column !== 'full' && next.column !== 'full' && previous.column !== next.column) return null
  if (Math.abs(previous.size - next.size) > 0.3) return null
  // Baseline gap of a wrapped line is one leading: a title set at 16pt on a
  // 20pt leading is one line, so allow up to ~2.2× the type size.
  if (gap <= 0 || gap > next.size * 2.2) return null
  if (endsLikeSentence(previous.text)) return null
  if (wordCount(previous.text) >= MAX_HEADING_WORDS) return null
  // Either the first line runs nearly the full measure (a justified heading in
  // a column), or it is set at heading size — a centred two-line paper title is
  // short on both lines yet unmistakably one heading.
  const fillsWidth = previous.x1 - previous.x0 >= pageWidth * WRAP_WIDTH_SHARE
  const titleSized = bodySize > 0 && previous.size >= bodySize * LARGE_HEADING_RATIO
  if (!fillsWidth && !titleSized) return null
  const text = `${previous.text} ${next.text}`.replace(/\s+/g, ' ').trim()
  if (text.length > MAX_HEADING_CHARS) return null
  return { ...previous, text, x1: Math.max(previous.x1, next.x1) }
}

/**
 * A bibliography entry that the heuristics mistook for a lettered subsection:
 * "Y. Tactile-VLA: Unlocking Vision-Language-Action", "O. Pfannenstiehl, et al.
 * A systematic study …". Such a row carries author-list punctuation, a year or
 * "et al.", which a real heading never does.
 */
function looksLikeBibliographyLine(line: Line): boolean {
  const text = line.text
  if (/\bet al\b/i.test(text)) return true
  if (/\(?(?:19|20)\d{2}\)?/.test(text)) return true
  // "D. M.; Bai, Y.; Herzig, R." — an initials/surname list: the marker is
  // followed by an initial, a comma or a semicolon.
  if (/^[A-Z]\.\s+(?:[A-Z]\.|[A-Z][a-z]+\s*[,;])/u.test(text)) return true
  // "A. Smith, B. Jones" — surname followed by a comma-separated further name.
  // A section heading ("A. Data Source") has no comma after its first words.
  return /^[A-Z]\.\s+\p{Lu}[\p{L}'’-]+\s*,\s*\p{Lu}/u.test(text)
}

/**
 * An appendix heading that follows the bibliography ("A Additional
 * Implementation Details", "A. Appendix"). These restart at A and are short
 * title-like phrases, while a bibliography entry with the same marker shape is
 * long, punctuated prose.
 */
function isAppendixHeading(entry: { line: Line }): boolean {
  const text = entry.line.text
  if (!/^(?:[A-Z]\.?|[1-9]\d?\.?)\s+\p{Lu}/u.test(text)) return false
  if (wordCount(text) > 8) return false
  return !hasSentenceBreak(text) && !endsLikeSentence(text)
}

/**
 * Give every unnumbered heading a level from the document's own size tiers.
 *
 * The tiers are built from **all** headings, numbered ones included, because
 * that is what makes the result consistent: if chapters are set at 12pt and
 * "References" is also 12pt, they are the same tier and References must be a
 * chapter too; an 11pt "Experimental Setup" under a 12pt "5 Experiments" is one
 * tier down, so it becomes a subsection. Paper-title-sized runs (the largest
 * tier, well above body size) are excluded so they cannot push chapters down a
 * level. Numbered headings keep the depth their own numbering states.
 */
function assignTierLevels(entries: Array<{ line: Line; level: number }>, bodySize: number): void {
  const allSizes = [...new Set(entries.map((entry) => entry.line.size))].sort((left, right) => right - left)
  const titleFloor = bodySize > 0 ? bodySize * TITLE_SIZE_RATIO : Number.POSITIVE_INFINITY
  const chapterSizes = allSizes.filter((size) => size < titleFloor)
  const tiers: number[] = []
  for (const size of chapterSizes) {
    const last = tiers[tiers.length - 1]
    // ~2% tolerance: 11.9552 and 12 are the same tier.
    if (last === undefined || size < last * 0.98) tiers.push(size)
  }
  for (const entry of entries) {
    if (entry.level !== UNNUMBERED) continue
    const tier = tiers.findIndex((size) => entry.line.size >= size * 0.98)
    entry.level = Math.min((tier < 0 ? 0 : tier) + 1, 3)
  }
}

/** Extract flat heading rows in reading order, with levels inferred. */
export function extractOutline(pages: OutlinePage[]): AutoOutlineRow[] {
  const body = bodyStyle(pages)
  if (body.size <= 0) return []
  const tolerance = Math.min(4, Math.max(2, body.size * 0.4))

  // Per page: lines in reading order (columns handled), with the page width
  // kept for the wrapped-title test.
  const pagesInOrder: Array<{ width: number; lines: Line[] }> = []
  for (const [index, page] of pages.entries()) {
    const lines: Line[] = []
    for (const cluster of clusterLines(page.items, tolerance)) {
      // Judge the row as a whole first: a figure label row ("Stage1 Stage2",
      // "21 Tactile Sensors 26 Data Sources") or an author line is rejected
      // before the column cut scatters it into innocent-looking halves.
      const whole = toLine(cluster.items, index + 1, cluster.y)
      if (whole !== null && looksLikeLabelRow(whole)) continue
      const runs = splitAtColumns(cluster.items, page.width)
      for (const [position, run] of runs.entries()) {
        const line = toLine(run, index + 1, cluster.y)
        if (line === null || looksLikeLabelRow(line)) continue
        // Remember that this row was cut at a column gutter: a heading that ends
        // in a hyphen or comma is common there, while the same tail on a
        // full-width row means the line ran off the column edge.
        lines.push(runs.length === 1 ? line : { ...line, column: position === 0 ? 'left' : 'right' })
      }
    }
    pagesInOrder.push({ width: page.width, lines: orderPage(lines, page.width) })
  }

  // Running headers repeat on page after page; a heading does not.
  const seenOn = new Map<string, Set<number>>()
  for (const page of pagesInOrder) {
    for (const line of page.lines) {
      const key = line.text.toLowerCase()
      const pagesOf = seenOn.get(key) ?? new Set<number>()
      pagesOf.add(line.page)
      seenOn.set(key, pagesOf)
    }
  }

  const headed: Array<{ page: number; line: Line; level: number; width: number }> = []
  for (const page of pagesInOrder) {
    let kept = 0
    for (const line of page.lines) {
      if (kept >= MAX_ROWS_PER_PAGE) break
      const pagesOf = seenOn.get(line.text.toLowerCase())
      if (pagesOf !== undefined && pagesOf.size >= RUNNING_HEADER_PAGES) continue
      const level = headingLevel(line, leadingMarker(line), body)
      if (level === null) continue
      headed.push({ page: line.page, line, level, width: page.width })
      kept += 1
    }
  }

  // Merge wrapped titles first, so "… Asymmetric" + "Attention" is one row.
  const merged: Array<{ page: number; line: Line; level: number }> = []
  for (const entry of headed) {
    const previous = merged[merged.length - 1]
    if (previous !== undefined && previous.page === entry.page) {
      const joined = joinWrapped(previous.line, entry.line, entry.width, body.size)
      if (joined !== null) {
        merged[merged.length - 1] = { page: previous.page, line: joined, level: Math.min(previous.level, entry.level) }
        continue
      }
    }
    merged.push({ page: entry.page, line: entry.line, level: entry.level })
  }

  // The reference list is a wall of capitalized author names ("Y. Tactile-VLA:
  // Unlocking …") that no per-line rule can tell from a lettered subsection.
  // Once References/Bibliography is seen, a lettered or numbered row is kept
  // only when it is a real appendix heading (letters restart at A, numbers stay
  // small) — otherwise it is a bibliography entry. Chapters never resume after
  // the bibliography, so this cannot hide real structure.
  const referencesAt = merged.findIndex((entry) => /^references?$|^bibliography$|^参考文献$/i.test(entry.line.text.trim()))
  const structureRows = merged.filter((entry, index) => {
    // Before the bibliography a lettered row is structure; afterwards it needs
    // to look like an appendix heading rather than a reference entry.
    if (referencesAt < 0 || index <= referencesAt) return !looksLikeBibliographyLine(entry.line)
    return isAppendixHeading(entry)
  })

  // Unnumbered headings get their depth from the document's own size tiers:
  // the largest distinct heading size is a chapter, the next one a subsection.
  assignTierLevels(merged, body.size)

  // Drop repeats (a heading restated in its page header) and cap per page.
  const rows: AutoOutlineRow[] = []
  const seen = new Set<string>()
  const perPage = new Map<number, number>()
  for (const entry of structureRows) {
    const key = `${entry.page}:${entry.line.text}`
    if (seen.has(key)) continue
    const count = perPage.get(entry.page) ?? 0
    if (count >= MAX_ROWS_PER_PAGE) continue
    seen.add(key)
    perPage.set(entry.page, count + 1)
    rows.push({ page: entry.page, title: entry.line.text, level: entry.level })
  }
  return rows
}
