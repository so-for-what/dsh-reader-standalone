/**
 * Clue parsing + matching for the “I already know the paper” path.
 *
 * These rules decide whether a paste becomes an exact anchor (arXiv id / DOI) or
 * a free-text title, and how a fetched record is scored against them. Both are
 * pure, so this suite pins the behaviour without a network: a wrong parse
 * silently searches for a different paper, which is the failure mode users
 * cannot diagnose on their own.
 * @module dsh-reader/tests/lookup
 */

import { describe, expect, it } from 'vitest'
import {
  authorMatches,
  isCjkOnlyQuery,
  recordKey,
  extractArxivId,
  extractDoi,
  hasAnyClue,
  isExactAnchor,
  looksLikePersonName,
  parseLookupClues,
  rankLookupRecords,
  scoreLookupRecord,
  splitAuthorList,
  splitCitationLine,
  titleSimilarity,
  titleWords,
  type LookupRecord,
} from '../src/core/lookup.ts'

/** A record shaped like the ones the host adapters produce. */
function record(patch: Partial<LookupRecord> = {}): LookupRecord {
  return {
    id: '2405.12345',
    source: 'arxiv',
    title: 'Learning to See in the Dark',
    authors: 'Chen Chen, Qifeng Chen, Jia Xu, Vladlen Koltun',
    published: '2018-05-01',
    absUrl: 'https://arxiv.org/abs/2405.12345',
    pdfUrl: 'https://arxiv.org/pdf/2405.12345',
    abstract: 'We learn to see in the dark.',
    ...patch,
  }
}

describe('extractArxivId', () => {
  it('reads an id from every arXiv URL shape', () => {
    expect(extractArxivId('https://arxiv.org/abs/2405.12345')).toBe('2405.12345')
    expect(extractArxivId('https://arxiv.org/pdf/2405.12345v3')).toBe('2405.12345')
    expect(extractArxivId('http://arxiv.org/abs/2405.12345?context=cs')).toBe('2405.12345')
    expect(extractArxivId('arxiv.org/abs/2405.12345.')).toBe('2405.12345')
  })

  it('accepts the prefixed and bare forms, and strips the version', () => {
    expect(extractArxivId('arXiv:2405.12345v2')).toBe('2405.12345')
    expect(extractArxivId('2405.12345')).toBe('2405.12345')
    expect(extractArxivId('see 2405.12345 for details')).toBe('2405.12345')
  })

  it('handles legacy ids', () => {
    expect(extractArxivId('cs/0601001')).toBe('cs/0601001')
    expect(extractArxivId('https://arxiv.org/abs/cs/0601001v1')).toBe('cs/0601001')
  })

  it('does NOT read a DOI’s digits as an arXiv id', () => {
    // 10.1109/CVPR.2018.00347 contains 2018.00347, which is not an arXiv id.
    expect(extractArxivId('10.1109/CVPR.2018.00347')).toBe('')
  })

  it('does read the id out of an arXiv DOI', () => {
    expect(extractArxivId('10.48550/arXiv.2405.12345')).toBe('2405.12345')
  })

  it('returns empty for plain prose', () => {
    expect(extractArxivId('tactile representation learning')).toBe('')
    expect(extractArxivId('')).toBe('')
  })
})

describe('extractDoi', () => {
  it('takes the bare DOI and drops wrappers/trailing punctuation', () => {
    expect(extractDoi('https://doi.org/10.1109/CVPR.2018.00347')).toBe('10.1109/CVPR.2018.00347')
    expect(extractDoi('doi:10.1109/CVPR.2018.00347.')).toBe('10.1109/CVPR.2018.00347')
    expect(extractDoi('published as 10.1038/s41586-020-2649-2, finally')).toBe('10.1038/s41586-020-2649-2')
  })

  it('returns empty when there is no DOI', () => {
    expect(extractDoi('Learning to See in the Dark')).toBe('')
  })
})

describe('author splitting and name shapes', () => {
  it('splits a bibliography author list', () => {
    expect(splitAuthorList('Chen Chen, Qifeng Chen and Vladlen Koltun'))
      .toEqual(['Chen Chen', 'Qifeng Chen', 'Vladlen Koltun'])
  })

  it('accepts initials but rejects a sentence', () => {
    expect(looksLikePersonName('V. Koltun')).toBe(true)
    expect(looksLikePersonName('We learn to see in the dark')).toBe(false)
    expect(looksLikePersonName('Chen')).toBe(false)
    expect(looksLikePersonName('Chen 2018')).toBe(false)
  })

  it('refuses to split a list that is not made of names', () => {
    // Lowercase words, digits and over-long segments are not names.
    expect(splitAuthorList('learning to see in the dark')).toEqual([])
    expect(splitAuthorList('Chen 2018, Xu 2019')).toEqual([])
  })

  it('is a tokenizer, not the intent check — the caller decides', () => {
    // Documented contract: name-shape alone cannot tell a title's comma from a
    // name list's. `splitCitationLine` is where “is this an author list?” is
    // answered, and it refuses this one (see its own test above).
    expect(splitAuthorList('Tactile Sensing, A Review')).toEqual(['Tactile Sensing', 'A Review'])
    expect(splitCitationLine('Tactile Sensing, A Review')).toEqual({ authors: [], title: 'Tactile Sensing, A Review' })
  })
})

describe('splitCitationLine', () => {
  it('splits `Authors. Title. Year` into its parts', () => {
    const cited = splitCitationLine('Chen Chen, Qifeng Chen, Jia Xu, Vladlen Koltun. Learning to See in the Dark. 2018')
    expect(cited.authors).toEqual(['Chen Chen', 'Qifeng Chen', 'Jia Xu', 'Vladlen Koltun'])
    expect(cited.title).toBe('Learning to See in the Dark')
  })

  it('leaves a bare title alone', () => {
    const cited = splitCitationLine('Learning to See in the Dark')
    expect(cited.authors).toEqual([])
    expect(cited.title).toBe('Learning to See in the Dark')
  })

  it('does not treat a comma inside a title as an author separator', () => {
    const cited = splitCitationLine('Tactile Sensing: A Review, Part II')
    expect(cited.authors).toEqual([])
    expect(cited.title).toBe('Tactile Sensing: A Review, Part II')
  })
})

describe('parseLookupClues', () => {
  it('parses a bare title', () => {
    const clues = parseLookupClues('Learning to See in the Dark')
    expect(clues.title).toBe('Learning to See in the Dark')
    expect(clues.authors).toEqual([])
    expect(clues.arxivId).toBe('')
  })

  it('parses an arXiv URL into an exact id and drops it from the title', () => {
    const clues = parseLookupClues('https://arxiv.org/abs/2405.12345')
    expect(clues.arxivId).toBe('2405.12345')
    expect(clues.title).toBe('')
    expect(isExactAnchor(clues)).toBe(true)
  })

  it('parses a DOI paste as an exact anchor', () => {
    const clues = parseLookupClues('10.1109/CVPR.2018.00347')
    expect(clues.doi).toBe('10.1109/CVPR.2018.00347')
    expect(clues.arxivId).toBe('')
    expect(isExactAnchor(clues)).toBe(true)
  })

  it('parses a whole reference line into authors + title + year', () => {
    const clues = parseLookupClues('Jia Xu, Vladlen Koltun. Learning to See in the Dark. 2018')
    expect(clues.authors).toEqual(['Jia Xu', 'Vladlen Koltun'])
    expect(clues.title).toBe('Learning to See in the Dark')
    expect(clues.year).toBe('2018')
  })

  it('honours explicit field labels in either language', () => {
    const english = parseLookupClues('title: Learning to See in the Dark author: Vladlen Koltun year: 2018')
    expect(english.title).toBe('Learning to See in the Dark')
    expect(english.authors).toEqual(['Vladlen Koltun'])
    expect(english.year).toBe('2018')

    const chinese = parseLookupClues('标题：触觉表征学习 作者：蔡俊煜')
    expect(chinese.title).toBe('触觉表征学习')
    expect(chinese.authors).toEqual(['蔡俊煜'])
  })

  it('takes the LAST year as the publication year', () => {
    expect(parseLookupClues('A Survey from 2019 to 2024').year).toBe('2024')
  })

  it('keeps a year that is not a plausible publication year out of the clues', () => {
    expect(parseLookupClues('Learning to See in the Dark v1812').year).toBe('')
  })

  it('is empty for whitespace', () => {
    expect(hasAnyClue(parseLookupClues('   '))).toBe(false)
  })

  it('strips quoting characters from a pasted title', () => {
    // Pasting `"Learning to See in the Dark"` is common; the quotes are quoting,
    // not content, and nesting them inside arXiv's all:"…" breaks the query.
    expect(parseLookupClues('"Learning to See in the Dark"').title).toBe('Learning to See in the Dark')
    expect(parseLookupClues('“Learning to See in the Dark”').title).toBe('Learning to See in the Dark')
  })

  it('keeps trailing non-name text out of a labelled author field', () => {
    // `author: Vladlen Koltun tactile` used to become the query
    // `au:"Vladlen Koltun tactile"`, which matches nothing; the name is taken
    // and the remainder becomes the title.
    const clues = parseLookupClues('author: Vladlen Koltun tactile')
    expect(clues.authors).toEqual(['Vladlen Koltun'])
    expect(clues.title).toBe('tactile')
  })

  it('treats an id-only paste as an exact anchor with no title', () => {
    const clues = parseLookupClues('arXiv:2405.12345v2')
    expect(clues.arxivId).toBe('2405.12345')
    expect(clues.title).toBe('')
  })
})

describe('titleSimilarity', () => {
  it('scores an identical title at 1 and punctuation noise barely lower', () => {
    expect(titleSimilarity('Learning to See in the Dark', 'Learning to See in the Dark')).toBe(1)
    expect(titleSimilarity('Learning to See in the Dark', 'Learning to See in the Dark!')).toBe(1)
  })

  it('keeps a subtitle-bearing variant high (containment)', () => {
    const score = titleSimilarity('Tactile Representation Learning', 'Tactile Representation Learning: A Survey')
    expect(score).toBeGreaterThan(0.85)
  })

  it('is low for a different paper on the same topic', () => {
    expect(titleSimilarity('Learning to See in the Dark', 'Seeing Around Corners with Edges')).toBeLessThan(0.35)
  })

  it('does not reward one shared generic word out of many', () => {
    expect(titleSimilarity('Learning to See in the Dark', 'Learning')).toBeLessThan(0.4)
  })

  it('drops stopwords from the comparison', () => {
    expect(titleWords('A Survey of the Methods')).toEqual(['survey', 'methods'])
  })
})

describe('authorMatches', () => {
  it('matches on surname plus given name', () => {
    expect(authorMatches('Vladlen Koltun', 'Chen Chen, Qifeng Chen, Vladlen Koltun')).toBe(true)
    expect(authorMatches('Koltun', 'Chen Chen, Vladlen Koltun')).toBe(false)
  })

  it('matches an initial against the full given name', () => {
    expect(authorMatches('V. Koltun', 'Chen Chen, Vladlen Koltun')).toBe(true)
    expect(authorMatches('Vladlen Koltun', 'V. Koltun')).toBe(true)
  })

  it('does not match a different surname', () => {
    expect(authorMatches('Jia Xu', 'Chen Chen, Qifeng Chen')).toBe(false)
  })

  it('handles Chinese names as the last token', () => {
    expect(authorMatches('蔡俊煜', '蔡俊煜, 陈景润')).toBe(true)
  })
})

describe('scoreLookupRecord', () => {
  it('gives an arXiv id hit the maximum and says why', () => {
    const clues = parseLookupClues('arXiv:2405.12345')
    const scored = scoreLookupRecord(record(), clues)
    expect(scored.score).toBe(100)
    expect(scored.verdict).toBe('high')
    expect(scored.matchedBy).toContain('arXiv id 精确命中')
  })

  it('matches an id hit even when the record carries a version suffix', () => {
    // arXiv's `id_list` returns `1805.01934v2` while the parsed clue is stripped
    // (`1805.01934`). Comparing raw ids scored a perfect anchor 0 — a real bug
    // caught by the live end-to-end run, pinned here.
    const clues = parseLookupClues('arXiv:1805.01934')
    const scored = scoreLookupRecord(record({ id: '1805.01934v2' }), clues)
    expect(scored.score).toBe(100)
    expect(scored.matchedBy).toContain('arXiv id 精确命中')
  })

  it('does not match a different id that shares a prefix', () => {
    const clues = parseLookupClues('arXiv:1805.01934')
    expect(scoreLookupRecord(record({ id: '1805.01935' }), clues).score).toBeLessThan(100)
  })

  it('gives a DOI hit the maximum', () => {
    const clues = parseLookupClues('10.1109/CVPR.2018.00347')
    const scored = scoreLookupRecord(record({ doi: '10.1109/CVPR.2018.00347' }), clues)
    expect(scored.score).toBe(100)
    expect(scored.matchedBy).toContain('DOI 精确命中')
  })

  it('scores an exact title very high', () => {
    const clues = parseLookupClues('Learning to See in the Dark')
    const scored = scoreLookupRecord(record(), clues)
    expect(scored.score).toBeGreaterThanOrEqual(90)
    expect(scored.verdict).toBe('high')
  })

  it('demotes a same-title record whose authors disagree', () => {
    const clues = parseLookupClues('Learning to See in the Dark author: Someone Else')
    const withWrongAuthor = scoreLookupRecord(record(), clues)
    const clues2 = parseLookupClues('Learning to See in the Dark author: Vladlen Koltun')
    const withRightAuthor = scoreLookupRecord(record(), clues2)
    expect(withRightAuthor.score).toBeGreaterThan(withWrongAuthor.score)
  })

  it('penalises a wildly wrong year', () => {
    const clues = parseLookupClues('Learning to See in the Dark 2018')
    const right = scoreLookupRecord(record(), clues)
    const wrong = scoreLookupRecord(record({ published: '2010-01-01' }), clues)
    expect(wrong.score).toBeLessThan(right.score)
  })

  it('gives an author-only search a neutral usable score', () => {
    const clues = parseLookupClues('Vladlen Koltun')
    expect(clues.authors.length + (clues.title === '' ? 0 : 1)).toBeGreaterThan(0)
    const scored = scoreLookupRecord(record(), { ...clues, title: '', authors: ['Vladlen Koltun'] })
    expect(scored.score).toBeGreaterThanOrEqual(60)
  })

  it('never exceeds 100 or goes below 0', () => {
    const clues = parseLookupClues('Learning to See in the Dark Vladlen Koltun 2018')
    const scored = scoreLookupRecord(record(), clues)
    expect(scored.score).toBeLessThanOrEqual(100)
    expect(scored.score).toBeGreaterThanOrEqual(0)
  })
})

describe('recordKey (de-duplication identity)', () => {
  it('treats arXiv versions as the same paper', () => {
    // arXiv's feed says `1805.01934v1`, Semantic Scholar says `1805.01934`.
    // Keying on the raw id listed the same paper twice — once per source.
    expect(recordKey({ id: '1805.01934v1' })).toBe(recordKey({ id: '1805.01934' }))
    expect(recordKey({ id: '2405.12345v12' })).toBe('2405.12345')
  })

  it('normalizes a doi:-prefixed id and ignores its case', () => {
    expect(recordKey({ id: 'doi:10.1109/CVPR.2018.00347' })).toBe('doi:10.1109/cvpr.2018.00347')
    expect(recordKey({ id: 'doi:10.1109/cvpr.2018.00347' })).toBe(recordKey({ id: 'doi:10.1109/CVPR.2018.00347' }))
  })

  it('leaves an opaque id alone', () => {
    expect(recordKey({ id: 's2:abc123' })).toBe('s2:abc123')
  })
})

describe('isCjkOnlyQuery', () => {
  it('flags a Chinese-only query', () => {
    expect(isCjkOnlyQuery('触觉表征学习')).toBe(true)
    expect(isCjkOnlyQuery('标题：触觉表征学习 作者：蔡俊煜')).toBe(true)
  })

  it('does not flag a query carrying indexable Latin text', () => {
    expect(isCjkOnlyQuery('触觉表征 learning')).toBe(false)
    expect(isCjkOnlyQuery('Vladlen Koltun')).toBe(false)
    expect(isCjkOnlyQuery('')).toBe(false)
  })
})

describe('rankLookupRecords', () => {
  it('orders by score and keeps the evidence from both copies', () => {
    const clues = parseLookupClues('Learning to See in the Dark')
    const ranked = rankLookupRecords([
      record({ id: 'other', title: 'Unrelated Work on Frogs', source: 'openalex' }),
      record({ id: '2405.12345', source: 'arxiv' }),
      record({ id: '2405.12345', title: 'Learning to See in the Dark', source: 'semantic-scholar', doi: '10.1/x' }),
    ], clues)
    expect(ranked[0]!.record.title).toBe('Learning to See in the Dark')
    // Same paper from two sources collapses to one row.
    expect(ranked.filter((entry) => entry.record.id === '2405.12345')).toHaveLength(1)
  })

  it('collapses an arXiv-id row and a DOI row for the same paper', () => {
    // The shapes that actually collide in practice: arXiv/S2 report
    // `1805.01934`, OpenAlex reports `doi:10.1109/...` and carries no arXiv id.
    // No single-id normalization can join them; the identity SET can.
    const clues = parseLookupClues('Learning to See in the Dark')
    const ranked = rankLookupRecords([
      record({ id: '1805.01934', source: 'arxiv', doi: '10.1109/CVPR.2018.00347' }),
      record({ id: 'doi:10.1109/CVPR.2018.00347', source: 'openalex', doi: '10.1109/CVPR.2018.00347', pdfUrl: '' }),
    ], clues)
    expect(ranked).toHaveLength(1)
    // The survivor must be the copy that can be downloaded.
    expect(ranked[0]!.record.pdfUrl).not.toBe('')
    expect(ranked[0]!.record.id).toBe('1805.01934')
  })

  it('keeps genuinely different papers apart', () => {
    const clues = parseLookupClues('Learning to See in the Dark')
    const ranked = rankLookupRecords([
      record({ id: '1805.01934', doi: '10.1/a' }),
      record({ id: 'doi:10.2/b', doi: '10.2/b', title: 'Another Paper Entirely' }),
    ], clues)
    expect(ranked).toHaveLength(2)
  })

  it('collapses the same paper reported with and without a version suffix', () => {
    const clues = parseLookupClues('Learning to See in the Dark')
    const ranked = rankLookupRecords([
      record({ id: '1805.01934v1', source: 'arxiv' }),
      record({ id: '1805.01934', source: 'semantic-scholar' }),
    ], clues)
    expect(ranked).toHaveLength(1)
  })

  it('drops records with no usable identity', () => {
    const clues = parseLookupClues('Learning to See in the Dark')
    const ranked = rankLookupRecords([
      record({ id: '', title: 'Learning to See in the Dark' }),
      record({ id: 'x', title: '   ' }),
    ], clues)
    expect(ranked).toHaveLength(0)
  })

  it('respects the limit', () => {
    const clues = parseLookupClues('Learning to See in the Dark')
    const many = Array.from({ length: 5 }, (_, index) => record({ id: `id${index}`, title: `Paper ${index}` }))
    expect(rankLookupRecords(many, clues, 2)).toHaveLength(2)
  })

  it('is stable for equal scores (source order is kept)', () => {
    const clues = parseLookupClues('Completely Different Query')
    const ranked = rankLookupRecords([
      record({ id: 'a', title: 'Alpha Paper' }),
      record({ id: 'b', title: 'Beta Paper' }),
    ], clues)
    expect(ranked.map((entry) => entry.record.id)).toEqual(['a', 'b'])
  })
})
