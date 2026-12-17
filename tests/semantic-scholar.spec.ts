/**
 * Semantic Scholar source: field mapping (arXiv-id-first identity), the optional
 * key, the hard time window, 429 retry, and the citation-graph “similar papers”
 * lookup.
 *
 * The adapter serializes its calls onto a ~1.1s grid, so these tests take a few
 * seconds each — that is the throttling being exercised, not slowness.
 * @module dsh-reader/tests/semantic-scholar
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchSemanticScholarCandidates,
  fetchSemanticScholarSimilar,
  mapSemanticScholarPaper,
  semanticScholarApiKey,
  semanticScholarHeaders,
  semanticScholarYearRange,
} from '../src/host/semantic-scholar.ts'
import type { SourceQuery } from '../src/host/recommend.ts'

afterEach(() => {
  vi.unstubAllEnvs()
})

/** One S2 paper as the API returns it. */
function s2Paper(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paperId: 'abc123',
    title: 'GelStereo: A Fingertip Visuotactile Sensor',
    abstract: 'Vision-based tactile sensing.',
    venue: 'NeurIPS',
    year: 2026,
    publicationDate: '2026-07-01',
    citationCount: 12,
    authors: [{ name: 'Alice Zhang' }, { name: 'Bob Li' }],
    externalIds: { ArXiv: '2607.12345', DOI: '10.1/x' },
    url: 'https://www.semanticscholar.org/paper/abc123',
    openAccessPdf: { url: 'https://pdfs.semanticscholar.org/abc.pdf' },
    ...over,
  }
}

function searchResponse(papers: Array<Record<string, unknown>>): Response {
  return new Response(JSON.stringify({ total: papers.length, data: papers }), {
    headers: { 'content-type': 'application/json' },
  })
}

const query = (over: Partial<SourceQuery> = {}): SourceQuery => ({
  phrases: ['tactile sensing'],
  categories: [],
  timeWindowDays: 0,
  maxCandidates: 20,
  ...over,
})

describe('semantic scholar mapping', () => {
  it('prefers the arXiv id so the pipeline sees one paper once', () => {
    const record = mapSemanticScholarPaper(s2Paper())!
    expect(record.id).toBe('2607.12345')
    expect(record.source).toBe('semantic-scholar')
    expect(record.pdfUrl).toBe('https://arxiv.org/pdf/2607.12345')
    expect(record.absUrl).toBe('https://www.semanticscholar.org/paper/abc123')
  })

  it('namespaces a paper with no arXiv id, and uses its open-access PDF', () => {
    const record = mapSemanticScholarPaper(s2Paper({ externalIds: {}, openAccessPdf: { url: 'https://pdfs.semanticscholar.org/a.pdf' } }))!
    expect(record.id).toBe('s2:abc123')
    expect(record.pdfUrl).toBe('https://pdfs.semanticscholar.org/a.pdf')
  })

  it('carries the venue, citation count and joined authors', () => {
    const record = mapSemanticScholarPaper(s2Paper())!
    expect(record.venue).toBe('NeurIPS')
    expect(record.citationCount).toBe(12)
    expect(record.authors).toBe('Alice Zhang, Bob Li')
    expect(record.published).toBe('2026-07-01')
  })

  it('falls back to a year-only date and omits empty fields', () => {
    const record = mapSemanticScholarPaper(s2Paper({ publicationDate: '', venue: '  ', citationCount: undefined }))!
    expect(record.published).toBe('2026-01-01')
    expect(record.venue).toBeUndefined()
    expect(record.citationCount).toBeUndefined()
  })

  it('drops stubs without a title or any identity', () => {
    expect(mapSemanticScholarPaper(s2Paper({ title: '' }))).toBeNull()
    expect(mapSemanticScholarPaper(s2Paper({ paperId: '', externalIds: {} }))).toBeNull()
    expect(mapSemanticScholarPaper(null)).toBeNull()
  })
})

describe('semantic scholar credentials', () => {
  it('sends no key header on the public pool, and the key when configured', () => {
    expect(semanticScholarHeaders('')).toEqual({})
    expect(semanticScholarHeaders('k123')).toEqual({ 'x-api-key': 'k123' })
  })

  it('reads the key from the environment, trimmed', () => {
    expect(semanticScholarApiKey({ S2_API_KEY: '  k123  ' })).toBe('k123')
    expect(semanticScholarApiKey({})).toBe('')
  })
})

describe('semantic scholar time window', () => {
  it('emits a year range beginning at the window edge', () => {
    const now = Date.UTC(2026, 8, 30)
    expect(semanticScholarYearRange(365, now)).toBe('2025-')
    expect(semanticScholarYearRange(90, now)).toBe('2026-')
  })

  it('emits nothing for 不限 or a nonsense window', () => {
    expect(semanticScholarYearRange(0)).toBe('')
    expect(semanticScholarYearRange(-1)).toBe('')
    expect(semanticScholarYearRange(Number.NaN)).toBe('')
  })
})

describe('semantic scholar search', () => {
  it('queries each phrase, de-duplicates by id and caps the result', async () => {
    const urls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      const phrase = new URL(url).searchParams.get('query')
      return searchResponse([
        s2Paper({ paperId: `p-${phrase}`, externalIds: { ArXiv: '2607.11111' } }),
        s2Paper({ paperId: `q-${phrase}`, externalIds: { ArXiv: phrase === 'a' ? '2607.22222' : '2607.33333' } }),
      ])
    }) as unknown as typeof fetch

    const records = await fetchSemanticScholarCandidates(
      query({ phrases: ['a', 'b'], maxCandidates: 3 }),
      undefined,
      fetchImpl,
    )
    expect(urls).toHaveLength(2)
    // One shared paper (2607.11111) appears twice but is stored once.
    expect(records.map((record) => record.id)).toEqual(['2607.11111', '2607.22222', '2607.33333'])
  })

  it('ANDS the time window into the query and turns a survey ask into a type filter', async () => {
    const urls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return searchResponse([s2Paper()])
    }) as unknown as typeof fetch
    await fetchSemanticScholarCandidates(
      query({ timeWindowDays: 90, typeFilter: true }),
      undefined,
      fetchImpl,
    )
    const params = new URL(urls[0]!).searchParams
    expect(params.get('year')).toBe(`${new Date(Date.now() - 90 * 86_400_000).getFullYear()}-`)
    expect(params.get('publicationTypes')).toBe('Review')
    expect(params.get('fields')).toContain('citationCount')
  })

  it('flags the exact paper a precise query is anchored on', async () => {
    const fetchImpl = (async () => searchResponse([s2Paper()])) as unknown as typeof fetch
    const records = await fetchSemanticScholarCandidates(
      query({ phrases: [], preciseTitle: 'GelStereo: A Fingertip Visuotactile Sensor', maxCandidates: 5 }),
      undefined,
      fetchImpl,
    )
    expect(records).toHaveLength(1)
    expect(records[0]!.isTarget).toBe(true)
  })

  it('sends the configured key as a header', async () => {
    vi.stubEnv('S2_API_KEY', 'secret-key')
    let seen: Record<string, string> = {}
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen = (init?.headers ?? {}) as Record<string, string>
      return searchResponse([s2Paper()])
    }) as unknown as typeof fetch
    await fetchSemanticScholarCandidates(query(), undefined, fetchImpl)
    expect(seen['x-api-key']).toBe('secret-key')
  })

  it('retries a 429 from the public pool and succeeds on the second attempt', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      if (calls === 1) return new Response('slow down', { status: 429 })
      return searchResponse([s2Paper()])
    }) as unknown as typeof fetch
    const records = await fetchSemanticScholarCandidates(query(), undefined, fetchImpl)
    expect(calls).toBe(2)
    expect(records).toHaveLength(1)
  })

  it('fails loudly after the attempt cap instead of returning a silent empty pool', async () => {
    const fetchImpl = (async () => new Response('slow down', { status: 429 })) as unknown as typeof fetch
    await expect(fetchSemanticScholarCandidates(query(), undefined, fetchImpl)).rejects.toThrow(/429/)
  })
})

describe('semantic scholar similar papers', () => {
  it('addresses an arXiv paper by ARXIV:<id>', async () => {
    const urls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return searchResponse([s2Paper()])
    }) as unknown as typeof fetch
    const records = await fetchSemanticScholarSimilar({ id: '2607.12345v2', title: 'x' }, 10, undefined, fetchImpl)
    expect(urls[0]).toContain('/paper/ARXIV%3A2607.12345v2/recommendations')
    expect(records).toHaveLength(1)
  })

  it('uses a bare paper id for an s2:-namespaced candidate', async () => {
    const urls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return searchResponse([])
    }) as unknown as typeof fetch
    await fetchSemanticScholarSimilar({ id: 's2:abc123', title: 'x' }, 10, undefined, fetchImpl)
    expect(urls[0]).toContain('/paper/abc123/recommendations')
  })

  it('does not call the API for an id it cannot address', async () => {
    let called = 0
    const fetchImpl = (async () => {
      called += 1
      return searchResponse([])
    }) as unknown as typeof fetch
    expect(await fetchSemanticScholarSimilar({ id: 'not-an-id', title: 'x' }, 10, undefined, fetchImpl)).toEqual([])
    expect(called).toBe(0)
  })
})
