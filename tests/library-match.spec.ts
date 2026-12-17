/**
 * “Already in the library” matching: an arXiv id in the file name, or a
 * normalized title that contains the candidate's.
 * @module dsh-reader/tests/library-match
 */

import { describe, expect, it } from 'vitest'
import { arxivIdOf, libraryPathFor, matchCandidatesToLibrary, MIN_MATCH_TITLE, type LibraryPaper } from '../src/core/library-match.ts'
import type { RecommenderCandidate } from '../src/core/types.ts'

function candidate(over: Partial<RecommenderCandidate> = {}): RecommenderCandidate {
  return {
    id: '2607.12345v1',
    source: 'arxiv',
    title: 'GelStereo Tip: A Spherical Fingertip Visuotactile Sensor',
    authors: 'A',
    published: '2026-07-01',
    url: 'u',
    pdfUrl: 'p',
    reason: 'r',
    score: 80,
    ...over,
  }
}

function paper(rel: string, title: string): LibraryPaper {
  return { rel, title }
}

describe('arxiv id extraction', () => {
  it('reads the versionless id from a candidate id or file name', () => {
    expect(arxivIdOf('2607.12345v2')).toBe('2607.12345')
    expect(arxivIdOf('gelstereo-tip-2607.12345v1')).toBe('2607.12345')
    expect(arxivIdOf('no id here')).toBe('')
  })
})

describe('library matching', () => {
  it('matches on the arXiv id embedded in the file name', () => {
    const papers = [paper('tmp/gelstereo-tip-2607.12345v1.pdf', 'gelstereo-tip-2607.12345v1')]
    expect(matchCandidatesToLibrary([candidate()], papers).get('2607.12345v1')).toBe('tmp/gelstereo-tip-2607.12345v1.pdf')
  })

  it('matches a hand-filed PDF by title when no id is in the name', () => {
    const papers = [paper('正式/触觉/GelStereo Tip A Spherical Fingertip Visuotactile Sensor.pdf', 'GelStereo Tip A Spherical Fingertip Visuotactile Sensor')]
    expect(libraryPathFor(candidate(), papers)).toBe('正式/触觉/GelStereo Tip A Spherical Fingertip Visuotactile Sensor.pdf')
  })

  it('does not match a short title that would hit half the library', () => {
    const short = candidate({ id: '2607.99999', title: 'A Survey' })
    expect(libraryPathFor(short, [paper('x/A Survey.pdf', 'A Survey')])).toBe('')
    expect('a survey'.length).toBeLessThan(MIN_MATCH_TITLE)
  })

  it('leaves unmatched candidates out of the map', () => {
    const papers = [paper('other/2607.00001.pdf', '2607.00001')]
    expect(matchCandidatesToLibrary([candidate()], papers).size).toBe(0)
  })

  it('is a no-op on an empty library', () => {
    expect(matchCandidatesToLibrary([candidate()], []).size).toBe(0)
  })

  it('maps several candidates in one pass', () => {
    const papers = [
      paper('tmp/one-2607.11111.pdf', 'one-2607.11111'),
      paper('正式/two-2607.22222.pdf', 'two-2607.22222'),
    ]
    const first = candidate({ id: '2607.11111', title: 'One' })
    const second = candidate({ id: '2607.22222', title: 'Two' })
    const third = candidate({ id: '2607.33333', title: 'Three' })
    const matched = matchCandidatesToLibrary([first, second, third], papers)
    expect([...matched.keys()]).toEqual(['2607.11111', '2607.22222'])
  })
})
