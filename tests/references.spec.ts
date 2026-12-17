/**
 * Tests for the reference-parsing pure helpers: section locating, entry
 * splitting, field extraction (title / authors / year / venue), BibTeX
 * generation, title fingerprinting and the online-search URL + arXiv id guard.
 * @module dsh-reader/tests/references
 */

import { describe, expect, it } from 'vitest'
import {
  arxivIdIn,
  bibtexKey,
  doiIn,
  entryLink,
  expandIndexFilter,
  findReferenceLikeStart,
  findReferencesStart,
  isUnnumberedEntryStart,
  normalizeTitle,
  parseReferenceEntry,
  referenceMatchesFilter,
  scholarSearchUrl,
  splitReferenceEntries,
  stripEntryMarker,
  toBibtex,
} from '../src/core/references.ts'
import { ReferencesService } from '../src/host/references.ts'
import type { LibraryService } from '../src/host/library.ts'

const FULL_TEXT = [
  'Abstract ... body ...',
  '',
  'References',
  '[1] J. Smith and A. Brown. "Tactile representation learning." IEEE RA-L, 2023.',
  '[2] K. Lee. Deep touch. Journal of Robotics, 2022. https://arxiv.org/abs/2201.10001',
  '[3] M. Chen et al., "Visuotactile sensors", ICRA, 2021.',
].join('\n')

describe('findReferencesStart', () => {
  it('locates the references heading in the tail of a paper', () => {
    const start = findReferencesStart(FULL_TEXT)
    expect(start).toBeGreaterThan(0)
    const segment = FULL_TEXT.slice(start)
    expect(segment).toContain('[1] J. Smith')
    expect(segment).not.toContain('Abstract')
  })

  it('accepts Chinese headings, tolerates the piped variant, and returns -1 when absent', () => {
    expect(findReferencesStart('正文内容\n\n参考文献\n[1] a')).toBeGreaterThan(0)
    expect(findReferencesStart('body\n\nReferences') ).toBeGreaterThan(0)
    expect(findReferencesStart('no references here')).toBe(-1)
  })
})

describe('findReferenceLikeStart', () => {
  it('recovers a numbered list with no heading (scan / heading-less style)', () => {
    const text = 'Some body text with no References heading.\n\n[1] A. Author. First work. 2023.\n[2] B. Author. Second work. 2022.'
    const at = findReferenceLikeStart(text)
    expect(at).toBeGreaterThan(0)
    expect(text.slice(at)).toContain('[1] A. Author')
    expect(text.slice(at)).not.toContain('Some body')
  })

  it('ignores bare dot-form markers (body subsection headings, not refs)', () => {
    expect(findReferenceLikeStart('preamble lines\n\n1. First entry title.\n2. Second entry.')).toBe(-1)
  })

  it('returns -1 when nothing looks like a numbered list exists', () => {
    expect(findReferenceLikeStart('just a short blurb, no numbers at all.')).toBe(-1)
  })
})

describe('splitReferenceEntries / stripEntryMarker', () => {
  it('splits numbered entries and joins wrapped lines', () => {
    const segment = 'References\n[1] J. Smith. "A paper."\n    with a wrap.\n[2] K. Lee. Deep touch.'
    const entries = splitReferenceEntries(segment)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toContain('with a wrap')
  })

  it('does not truncate long lists at the old 200-entry cap', () => {
    // A 453-entry survey (real case) must not be cut at 200.
    const segment = Array.from({ length: 453 }, (_, i) => `[${i + 1}] Author ${i + 1}. Paper ${i + 1}. 2020.`).join('\n')
    const entries = splitReferenceEntries(segment)
    expect(entries).toHaveLength(453)
    expect(entries[452]).toContain('Paper 453')
  })

  it('parses bracket and dot numbered markers', () => {
    expect(stripEntryMarker('[3] Hello world')).toBe('Hello world')
    expect(stripEntryMarker('12. Hello world')).toBe('Hello world')
    expect(stripEntryMarker('7) Hello world')).toBe('Hello world')
    expect(stripEntryMarker('no marker')).toBe('no marker')
  })

  // AAAI / ACM / NeurIPS print no ordinal at all. Five of thirteen papers in the
  // reference library used this style and split into ZERO entries, which is why
  // they contributed no citation edges at all.
  it('splits unnumbered author-year entries (AAAI style)', () => {
    const segment = [
      'References',
      'Beyer, L., Steiner, A., Pinto, A. S., Kolesnikov, A., et al. Paligemma: A versatile 3b',
      'vlm for transfer. arXiv preprint arXiv:2407.07726, 2024.',
      'Chen, K.; Long, Y.; and Shang, M. 2026. PIPHEN: Physical Interaction Prediction.',
      'Wu, S.; You, L.; Zhu, J. 2026. Touch-aware world action models.',
    ].join('\n')
    const entries = splitReferenceEntries(segment)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toContain('Paligemma')
    // The wrapped second line stays attached to its own entry.
    expect(entries[0]).toContain('vlm for transfer')
    expect(entries[1]).toContain('PIPHEN')
    expect(entries[2]).toContain('Touch-aware')
  })

  it('does not re-split a numbered list on surnames', () => {
    // A numbered list also contains author surnames; the ordinal mode must win
    // for the whole segment, or every surname would start a bogus entry.
    const segment = [
      '[1] Beyer, L., Steiner, A. 2024. Paligemma.',
      '[2] Chen, K.; Long, Y. 2026. PIPHEN.',
    ].join('\n')
    const entries = splitReferenceEntries(segment)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toContain('Paligemma')
    expect(entries[1]).toContain('PIPHEN')
  })

  it('does not mistake body prose for an unnumbered entry head', () => {
    // A sentence opening with a capitalised word followed by a comma and an
    // initial-like token must not start an entry when there is no year/list.
    expect(isUnnumberedEntryStart('However, a lower bound follows.')).toBe(false)
    expect(isUnnumberedEntryStart('In this paper, we study touch.')).toBe(false)
    expect(isUnnumberedEntryStart('[1] Beyer, L. 2024. Paligemma.')).toBe(false)
    expect(isUnnumberedEntryStart('Chen, K.; Long, Y. 2026. PIPHEN.')).toBe(true)
  })
})

describe('parseReferenceEntry', () => {
  it('extracts quoted titles with authors before and venue after', () => {
    const entry = parseReferenceEntry('[1] J. Smith and A. Brown. "Tactile representation learning." IEEE RA-L, 2023.', 1)
    expect(entry.index).toBe(1)
    expect(entry.title).toBe('Tactile representation learning')
    expect(entry.authors).toContain('J. Smith')
    expect(entry.year).toBe('2023')
    expect(entry.venue).toContain('IEEE RA-L')
  })

  it('handles parenthesized-style entries (commas around the quoted title)', () => {
    const entry = parseReferenceEntry('[3] M. Chen et al., "Visuotactile sensors", ICRA, 2021.', 3)
    expect(entry.title).toBe('Visuotactile sensors')
    expect(entry.authors).toContain('M. Chen')
    expect(entry.venue).toContain('ICRA')
  })

  it('falls back to first-sentence splitting when the title is unquoted', () => {
    const entry = parseReferenceEntry('[2] K. Lee. Deep touch. Journal of Robotics, 2022.', 2)
    expect(entry.title).toBe('Deep touch')
    expect(entry.authors).toBe('K. Lee')
    expect(entry.venue).toContain('Journal of Robotics')
  })

  it('never loses the raw text', () => {
    const entry = parseReferenceEntry('   [5] A bare line', 5)
    expect(entry.raw).toBe('A bare line')
  })
})

describe('BibTeX generation', () => {
  it('builds an article-shaped entry from parsed fields', () => {
    const entry = parseReferenceEntry('[1] J. Smith and A. Brown. "Tactile representation learning." IEEE RA-L, 2023.', 1)
    const bib = toBibtex(entry)
    expect(bib).toContain('@article{')
    expect(bib).toContain('title = {Tactile representation learning}')
    expect(bib).toContain('author = {J. Smith and A. Brown}')
    expect(bib).toContain('journal = {IEEE RA-L}')
    expect(bib).toContain('year = {2023}')
    expect(bib).toContain('smith2023')
  })

  it('derives a citation key from first-author surname + year', () => {
    expect(bibtexKey({ index: 2, raw: '', title: 't', authors: 'K. Lee', year: '2022', venue: '' })).toBe('lee20222')
  })

  it('escapes special characters in field values', () => {
    const short = toBibtex({ index: 1, raw: 'x', title: 'A #B & {C}', authors: 'X', year: '2020', venue: '' })
    expect(short).toContain('A \\#B \\& \\{C\\}')
  })
})

describe('normalizeTitle / scholar / arxiv id', () => {
  it('produces a stable fingerprint for matching', () => {
    expect(normalizeTitle('  A-B, & the Cat 123! ')).toBe('a b the cat 123')
    expect(normalizeTitle('中英混合 Title')).toBe('中英混合 title')
  })

  it('builds a Google Scholar search URL from a title', () => {
    expect(scholarSearchUrl('tactile representation')).toContain('scholar.google.com/scholar')
    expect(scholarSearchUrl('tactile representation')).toContain('q=tactile+representation')
  })

  it('pulls an arXiv id out of a reference body when present', () => {
    expect(arxivIdIn('https://arxiv.org/abs/2201.10001')).toBe('2201.10001')
    expect(arxivIdIn('arXiv: 2302.12345')).toBe('2302.12345')
    expect(arxivIdIn('no id here')).toBe('')
  })

  it('extracts a DOI, tolerating stray spacing in the suffix', () => {
    expect(doiIn('URL https://doi.org/10.1109/TRO.2025.3576970 .')).toBe('10.1109/TRO.2025.3576970')
    expect(doiIn('https://doi.org/10.1109/TRO. 2025.3576970 .')).toBe('10.1109/TRO.2025.3576970')
    expect(doiIn('bare 10.1007/s00371-021-02185-x end')).toBe('10.1007/s00371-021-02185-x')
    expect(doiIn('no doi here')).toBe('')
  })

  it('builds a direct link preferring DOI, else any http URL', () => {
    expect(entryLink('see https://doi.org/10.1109/TRO.2025.3576970 .')).toBe('https://doi.org/10.1109/TRO.2025.3576970')
    expect(entryLink('available at https://example.com/papers/x.pdf')).toBe('https://example.com/papers/x.pdf')
    expect(entryLink('just a title, no link')).toBe('')
  })
})

describe('expandIndexFilter / referenceMatchesFilter', () => {
  const entry = (index: number): Parameters<typeof referenceMatchesFilter>[0] => ({
    index,
    raw: `[${index}] some body`,
    title: `Title ${index}`,
    authors: `Author ${index}`,
    year: '2023',
    venue: 'V',
  })

  it('expands single / list / range bracket expressions', () => {
    expect([...expandIndexFilter('[2]')!]).toEqual([2])
    expect([...expandIndexFilter('[2,5,8]')!].sort((a, b) => a - b)).toEqual([2, 5, 8])
    expect([...expandIndexFilter('[2-5]')!].sort((a, b) => a - b)).toEqual([2, 3, 4, 5])
    // reversed range is the same set
    expect([...expandIndexFilter('[5-2]')!].sort((a, b) => a - b)).toEqual([2, 3, 4, 5])
    // whitespace tolerated
    expect([...expandIndexFilter('[ 2 , 5 ]')!].sort((a, b) => a - b)).toEqual([2, 5])
    // not a bracket expression
    expect(expandIndexFilter('tactile')).toBeNull()
  })

  it('filters by exact index via a bracket expression', () => {
    expect(referenceMatchesFilter(entry(2), '[2]')).toBe(true)
    expect(referenceMatchesFilter(entry(3), '[2]')).toBe(false)
    expect(referenceMatchesFilter(entry(4), '[2-5]')).toBe(true)
    expect(referenceMatchesFilter(entry(6), '[2-5]')).toBe(false)
    expect(referenceMatchesFilter(entry(8), '[2,5,8]')).toBe(true)
  })

  it('keeps plain-text substring matching over title/author/venue/index', () => {
    expect(referenceMatchesFilter(entry(7), 'title 7')).toBe(true)
    expect(referenceMatchesFilter(entry(7), 'author 7')).toBe(true)
    expect(referenceMatchesFilter(entry(7), 'author 9')).toBe(false)
    // the bare index also matches, so typing 7 finds entry 7
    expect(referenceMatchesFilter(entry(7), '7')).toBe(true)
  })

  it('empty keyword matches everything', () => {
    expect(referenceMatchesFilter(entry(1), '')).toBe(true)
    expect(referenceMatchesFilter(entry(1), '   ')).toBe(true)
  })
})

describe('ReferencesService (host, end to end on a stubbed library)', () => {
  /** A single-page minimal PDF whose text layer carries a References tail. */
  const streamLines = [
    'BT /F1 10 Tf 20 700 Td(Abstract body.)Tj',
    '0 -14 Td(References)Tj',
    '0 -14 Td([1] J. Smith. "A tactile ref." IEEE RA-L, 2023.)Tj',
    '0 -14 Td([2] K. Lee. Deep touch. Journal of Robotics, 2022.)Tj',
    'ET',
  ].join('\n')

  function buildPdf(): Uint8Array {
    const stream = Buffer.from(streamLines, 'utf8')
    const pdf = [
      '%PDF-1.4',
      '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
      '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 700]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
      `4 0 obj<</Length ${stream.length}>>stream`,
      stream.toString(),
      'endstream endobj',
      '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
      'trailer<</Size 6/Root 1 0 R>>',
      '%%EOF',
    ].join('\n')
    return new Uint8Array(Buffer.from(pdf, 'utf8'))
  }

  function stubLibrary(readFile: LibraryService['readFile']): LibraryService {
    return { readFile } as unknown as LibraryService
  }

  it('extracts and parses the references of a library PDF', async () => {
    const data = buildPdf()
    const library = stubLibrary(async () => ({ ok: true, value: { data, mime: 'application/pdf', size: data.byteLength } }))
    const service = new ReferencesService(library)
    const result = await service.extract('/ws', 'a.pdf')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.entries.length).toBeGreaterThanOrEqual(2)
      expect(result.value.entries[0]?.title).toBe('A tactile ref')
      expect(result.value.entries[0]?.authors).toContain('J. Smith')
      expect(result.value.entries[0]?.year).toBe('2023')
    }
  })

  it('reports the library failure instead of throwing', async () => {
    const library = stubLibrary(async () => ({ ok: false, error: { code: 'not-found', message: 'no' } }))
    const service = new ReferencesService(library)
    const result = await service.extract('/ws', 'missing.pdf')
    expect(result.ok).toBe(false)
  })
})
