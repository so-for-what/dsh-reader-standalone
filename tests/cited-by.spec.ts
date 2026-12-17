/**
 * Tests for the cited-by (reverse citation) pipeline: the pure reversals /
 * OpenAlex URL construction & JSON parsing (core), plus the host service's
 * two layers — in-library reversal over a real CitationService build, and the
 * OpenAlex online lookup with an injected fetch.
 * @module dsh-reader/tests/cited-by
 */

import { describe, expect, it } from 'vitest'
import {
  buildCitationGraph,
  citedByFromGraph,
  matchOpenAlexWork,
  openAlexCitedByUrl,
  openAlexWorkSearchUrl,
  parseOpenAlexCitedBy,
  parseOpenAlexWork,
  type CiteGraph,
  type CitePaperRefs,
} from '../src/core/citations.ts'
import { CitedByService } from '../src/host/cited-by.ts'
import type { CitationService } from '../src/host/citations.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

describe('citedByFromGraph', () => {
  const graph: CiteGraph = {
    papers: [
      { rel: 'A.pdf', title: 'Alpha Paper' },
      { rel: 'B.pdf', title: 'Beta Paper' },
      { rel: 'C.pdf', title: 'Gamma Paper' },
      { rel: 'D.pdf', title: 'Delta Paper' },
    ],
    edges: [
      { source: 'A.pdf', target: 'B.pdf', via: 'ref-to-beta' },
      { source: 'C.pdf', target: 'B.pdf', via: 'ref-to-beta-2' },
      { source: 'A.pdf', target: 'D.pdf' },
    ],
  }

  it('lists every in-library paper whose edge targets the given rel', () => {
    const cited = citedByFromGraph(graph, 'B.pdf')
    expect(cited.map((item) => item.rel).sort()).toEqual(['A.pdf', 'C.pdf'])
    expect(cited[0]?.title).toBe('Alpha Paper')
  })

  it('returns no citing papers for an un-cited rel', () => {
    expect(citedByFromGraph(graph, 'D.pdf')).toHaveLength(1) // A cites D
    expect(citedByFromGraph(graph, 'missing.pdf')).toHaveLength(0)
  })

  it('dedupes multiple edges from the same source', () => {
    const dup: CiteGraph = {
      papers: [{ rel: 'A.pdf', title: 'A' }, { rel: 'B.pdf', title: 'B' }],
      edges: [
        { source: 'A.pdf', target: 'B.pdf', via: 'one' },
        { source: 'A.pdf', target: 'B.pdf', via: 'two' },
      ],
    }
    expect(citedByFromGraph(dup, 'B.pdf')).toHaveLength(1)
  })

  it('works against a graph produced by buildCitationGraph (end-to-end reversal)', () => {
    const papersWithRefs: CitePaperRefs[] = [
      { paper: { rel: 'X.pdf', title: 'Reinforcement Learning for Robot Manipulation' }, refs: ['Wikipedia. Adaptive Tactile Sensing Platform. 2021.'] },
      { paper: { rel: 'Y.pdf', title: 'Adaptive Tactile Sensing Platform' }, refs: [] },
    ]
    const built = buildCitationGraph(papersWithRefs)
    const cited = citedByFromGraph(built, 'Y.pdf')
    expect(cited.map((item) => item.rel)).toEqual(['X.pdf'])
  })
})

describe('OpenAlex URL construction', () => {
  it('builds a title-search URL', () => {
    const url = openAlexWorkSearchUrl('Deep learning')
    expect(url).toContain('api.openalex.org/works')
    expect(url).toContain('search=Deep+learning')
    expect(url).toContain('per-page=1')
  })

  it('builds a cited-by filter URL for a work id', () => {
    const url = openAlexCitedByUrl('W2919115771', 25)
    // URLSearchParams percent-encodes the colon inside the filter/sort values;
    // the encoded forms decode correctly on the wire and are accepted.
    expect(url).toContain('filter=cites%3AW2919115771')
    expect(url).toContain('per-page=25')
    expect(url).toContain('sort=cited_by_count%3Adesc')
  })
})

describe('OpenAlex work parsing', () => {
  it('parses one work result', () => {
    const item = parseOpenAlexWork({
      id: 'https://openalex.org/W2919115771',
      title: 'Deep learning',
      doi: 'https://doi.org/10.1038/nature14539',
      publication_year: 2015,
      cited_by_count: 84084,
    })
    expect(item.openalexId).toBe('W2919115771')
    expect(item.title).toBe('Deep learning')
    expect(item.year).toBe('2015')
    expect(item.citedByCount).toBe('84084')
    expect(item.doi).toBe('https://doi.org/10.1038/nature14539')
    expect(item.url).toBe('https://openalex.org/W2919115771')
  })

  it('parses a works payload into a list, dropping empties', () => {
    const items = parseOpenAlexCitedBy({
      meta: { count: 2 },
      results: [
        { id: 'https://openalex.org/W1', title: 'One', publication_year: 2020, cited_by_count: 3 },
        { id: 'https://openalex.org/W2', title: 'Two' },
        { id: 'https://openalex.org/W3', title: '' },
        'not-an-object',
      ],
    })
    expect(items.map((item) => item.title)).toEqual(['One', 'Two'])
  })

  it('tolerates a malformed payload', () => {
    expect(parseOpenAlexCitedBy(null)).toEqual([])
    expect(parseOpenAlexCitedBy({ results: 'nope' })).toEqual([])
    expect(parseOpenAlexCitedBy({})).toEqual([])
  })
})

describe('matchOpenAlexWork (title confidence check)', () => {
  const payload = {
    results: [{ id: 'https://openalex.org/W42', title: 'Tactile Representation Learning for Dexterous Manipulation', publication_year: 2023, cited_by_count: 7 }],
  }

  it('matches an exact / contained title', () => {
    const hit = matchOpenAlexWork(payload, 'Tactile Representation Learning for Dexterous Manipulation')
    expect(hit?.openalexId).toBe('W42')
  })

  it('rejects a clearly different top-1 (no long common prefix)', () => {
    expect(matchOpenAlexWork(payload, 'Dermatology classification with deep networks')).toBeNull()
  })

  it('rejects empty queries and empty results', () => {
    expect(matchOpenAlexWork({ results: [] }, 'anything')).toBeNull()
    expect(matchOpenAlexWork(payload, '   ')).toBeNull()
  })

  it('accepts a title that shares a long-enough prefix even when tail differs', () => {
    const hit = matchOpenAlexWork(payload, 'Tactile Representation Learning for Dexterous Manipulation and Grasping')
    expect(hit?.openalexId).toBe('W42')
  })
})

describe('CitedByService (host, injected fetch)', () => {
  const gate: WorkspaceGate = async () => ({ ok: true, canonical: '/tmp/library' })
  const citations = { build: async () => ({ ok: true, value: { papers: [], edges: [] } }) } as unknown as CitationService

  it('library layer reverses the citation graph (empty graph → no citing papers)', async () => {
    const service = new CitedByService(gate, citations)
    const result = await service.library('/tmp/library', 'some.pdf')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.items).toEqual([])
  })

  it('online layer calls OpenAlex and parses the cited-by list', async () => {
    const calls: string[] = []
    const fetchImpl = async (url: string | URL | Request): Promise<Response> => {
      const href = String(url)
      calls.push(href)
      // The colon in `cites:W7` is percent-encoded as %3A by URLSearchParams.
      const body = href.includes('filter=cites%3AW7')
        ? JSON.stringify({ results: [
          { id: 'https://openalex.org/W9', title: 'Citing work', publication_year: 2021, cited_by_count: 4 },
        ] })
        : JSON.stringify({ results: [
          { id: 'https://openalex.org/W7', title: 'Vision Transformer Modules', publication_year: 2020, cited_by_count: 2 },
        ] })
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const service = new CitedByService(gate, citations, fetchImpl as unknown as typeof fetch)
    const result = await service.online('/tmp/library', 'Vision Transformer Modules')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.located?.openalexId).toBe('W7')
    expect(result.value.items.map((item) => item.title)).toEqual(['Citing work'])
    expect(calls).toHaveLength(2)
    expect(calls.find((url) => url.includes('filter=cites%3AW7'))).toBeTruthy()
  })

  it('online layer returns located null when the search has no confident match', async () => {
    const fetchImpl = async (): Promise<Response> => new Response(JSON.stringify({ results: [
      { id: 'https://openalex.org/W3', title: 'Unrelated Survey', publication_year: 2019 },
    ] }), { status: 200 })
    const service = new CitedByService(gate, citations, fetchImpl as unknown as typeof fetch)
    const result = await service.online('/tmp/library', 'Completely Different Direction')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.located).toBeNull()
      expect(result.value.items).toEqual([])
    }
  })

  it('online layer surfaces an HTTP failure as an error envelope', async () => {
    const fetchImpl = async (): Promise<Response> => new Response('nope', { status: 500 })
    const service = new CitedByService(gate, citations, fetchImpl as unknown as typeof fetch)
    const result = await service.online('/tmp/library', 'Some Paper')
    expect(result.ok).toBe(false)
  })

  it('online layer rejects an empty title', async () => {
    const service = new CitedByService(gate, citations)
    const result = await service.online('/tmp/library', '   ')
    expect(result.ok).toBe(false)
  })
})
