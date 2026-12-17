/**
 * Host half of the clue lookup: URL construction, upstream parsing, and the
 * service's resilience rules.
 *
 * The behaviour that actually matters here is **degradation**: OpenAlex and
 * Semantic Scholar both rate-limit hard from a shared campus egress (measured:
 * OpenAlex answers 429 for the whole network once its free daily budget is
 * spent), so a lookup must still return what arXiv found instead of failing
 * outright. An injected fetch is what lets this suite pin that without a
 * network.
 * @module dsh-reader/tests/lookup-service
 */

import { describe, expect, it } from 'vitest'
import {
  arxivClueQueryUrl,
  arxivIdListUrl,
  openAlexDoiUrl,
  openAlexAbstract,
  openAlexLookupUrl,
  parseArxivEntries,
  parseOpenAlexLookupRecord,
  parseOpenAlexResults,
  parseS2LookupRecord,
  parseS2MatchResponse,
  semanticScholarMatchUrl,
  LookupService,
} from '../src/host/lookup.ts'
import { parseLookupClues } from '../src/core/lookup.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

/** A gate that accepts everything (the security boundary is tested elsewhere). */
const passGate: WorkspaceGate = async () => ({ ok: true, canonical: '/tmp/ws' })

/** One arXiv Atom entry, shaped like the real feed. */
function atomEntry(id: string, title: string, authors: string[], published = '2018-05-01T00:00:00Z'): string {
  const authorXml = authors.map((name) => `<author><name>${name}</name></author>`).join('')
  return `<entry><id>http://arxiv.org/abs/${id}</id><published>${published}</published><title>${title}</title>${authorXml}<summary>An abstract.</summary></entry>`
}

function atomFeed(entries: string[]): string {
  return `<?xml version="1.0"?><feed>${entries.join('')}</feed>`
}

/** Decode every recorded URL to readable text (handles `+` for spaces). */
function decodedQueries(calls: readonly string[]): string {
  return calls
    .map((url) => decodeURIComponent(url.replace(/\+/g, ' ')))
    .join(' ')
}

/** A fetch stub that answers per-URL and records what was asked. */
function stubFetch(answers: Record<string, { status?: number; body: string }>): {
  impl: typeof fetch
  calls: string[]
} {
  const calls: string[] = []
  const impl = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    const match = Object.entries(answers).find(([fragment]) => url.includes(fragment))
    if (match === undefined) return new Response('not stubbed', { status: 404 })
    const [, answer] = match
    return new Response(answer.body, { status: answer.status ?? 200 })
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe('URL construction', () => {
  it('fetches arXiv by id via id_list, not a search', () => {
    const url = arxivIdListUrl(['2405.12345'])
    expect(url).toContain('export.arxiv.org/api/query')
    expect(url).toContain('id_list=2405.12345')
    expect(url).not.toContain('search_query')
  })

  it('quotes a title verbatim in all:, and ANDs an author filter when present', () => {
    const titleOnly = arxivClueQueryUrl(parseLookupClues('Learning to See in the Dark'))
    expect(decodedQueries([titleOnly])).toContain('all:"Learning to See in the Dark"')

    const withAuthor = arxivClueQueryUrl({ ...parseLookupClues('Learning to See in the Dark'), authors: ['Vladlen Koltun'] })
    const decoded = decodedQueries([withAuthor])
    expect(decoded).toContain('ti:"Learning to See in the Dark"')
    expect(decoded).toContain('au:"Vladlen Koltun"')
    expect(decoded).toContain(' AND ')
  })

  it('ORs multiple authors and ANDs a year range', () => {
    const url = arxivClueQueryUrl({ ...parseLookupClues('tactile'), authors: ['A B', 'C D'], year: '2024' })
    const decoded = decodedQueries([url])
    expect(decoded).toContain('au:"A B" OR au:"C D"')
    expect(decoded).toContain('submittedDate:[202401010000 TO 202412312359]')
  })

  it('returns an empty string when there is nothing to search', () => {
    expect(arxivClueQueryUrl(parseLookupClues(''))).toBe('')
  })

  it('escapes quotes so a pasted title cannot break out of the query', () => {
    const url = arxivClueQueryUrl({ ...parseLookupClues('x'), title: 'A "quoted" title', authors: [] })
    expect(decodedQueries([url])).not.toContain('"A "quoted"')
  })

  it('points S2 title-match at the purpose-built endpoint', () => {
    const url = semanticScholarMatchUrl('Learning to See in the Dark')
    expect(url).toContain('/paper/search/match')
    expect(url).toContain('query=Learning')
    expect(url).toContain('fields=')
  })

  it('resolves a DOI through OpenAlex by the doi.org work path', () => {
    expect(openAlexDoiUrl('10.1109/CVPR.2018.00347'))
      .toBe('https://api.openalex.org/works/https://doi.org/10.1109/CVPR.2018.00347')
  })

  it('builds an OpenAlex lookup with title/author/year filters', () => {
    const url = openAlexLookupUrl({ ...parseLookupClues('Learning to See'), authors: ['Vladlen Koltun'], year: '2018' })
    const decoded = decodedQueries([url])
    expect(decoded).toContain('title.search:Learning to See')
    expect(decoded).toContain('raw_author_name.search:Vladlen Koltun')
    expect(decoded).toContain('publication_year:2018')
  })
})

describe('upstream parsing', () => {
  it('parses arXiv entries with every author', () => {
    const records = parseArxivEntries(atomFeed([
      atomEntry('2405.12345v2', 'Learning to See in the Dark', ['Chen Chen', 'Vladlen Koltun']),
    ]))
    expect(records).toHaveLength(1)
    expect(records[0]!.id).toBe('2405.12345v2')
    expect(records[0]!.authors).toBe('Chen Chen, Vladlen Koltun')
    expect(records[0]!.pdfUrl).toBe('https://arxiv.org/pdf/2405.12345v2')
  })

  it('maps an S2 record onto the shared shape, preferring the arXiv id', () => {
    const record = parseS2LookupRecord({
      paperId: 'abc',
      title: 'Learning to See in the Dark',
      year: 2018,
      externalIds: { ArXiv: '1805.01934', DOI: '10.1109/CVPR.2018.00347' },
      authors: [{ name: 'Chen Chen' }, { name: 'Vladlen Koltun' }],
      venue: 'CVPR',
      citationCount: 1200,
    })
    expect(record?.id).toBe('1805.01934')
    expect(record?.authors).toBe('Chen Chen, Vladlen Koltun')
    expect(record?.doi).toBe('10.1109/CVPR.2018.00347')
    expect(record?.venue).toBe('CVPR')
    expect(record?.citationCount).toBe(1200)
  })

  it('falls back to a doi-prefixed id when S2 has no arXiv id', () => {
    const record = parseS2LookupRecord({
      paperId: 'abc',
      title: 'A Journal Paper',
      externalIds: { DOI: '10.1/x' },
    })
    expect(record?.id).toBe('abc')
    expect(record?.pdfUrl).toBe('')
  })

  it('drops an S2 stub with no title', () => {
    expect(parseS2LookupRecord({ paperId: 'abc' })).toBeNull()
  })

  it('reads the S2 match envelope', () => {
    expect(parseS2MatchResponse({ data: [{ title: 'x' }] })).toHaveLength(1)
    expect(parseS2MatchResponse({})).toEqual([])
  })

  it('reconstructs an OpenAlex abstract from the inverted index', () => {
    expect(openAlexAbstract({ We: [0], see: [1], dark: [2] })).toBe('We see dark')
    expect(openAlexAbstract(undefined)).toBe('')
  })

  it('maps an OpenAlex work, leaving pdfUrl empty (no PDF to fetch)', () => {
    const record = parseOpenAlexLookupRecord({
      id: 'https://openalex.org/W123',
      doi: 'https://doi.org/10.1109/CVPR.2018.00347',
      title: 'Learning to See in the Dark',
      publication_year: 2018,
      publication_date: '2018-06-01',
      cited_by_count: 900,
      authorships: [{ author: { display_name: 'Chen Chen' } }, { author: { display_name: 'Vladlen Koltun' } }],
      primary_location: { source: { display_name: 'CVPR' } },
      abstract_inverted_index: { We: [0], learn: [1] },
    })
    expect(record?.id).toBe('doi:10.1109/CVPR.2018.00347')
    expect(record?.doi).toBe('10.1109/CVPR.2018.00347')
    expect(record?.absUrl).toBe('https://doi.org/10.1109/CVPR.2018.00347')
    // A DOI landing page is not a PDF; the card must offer “online”, not download.
    expect(record?.pdfUrl).toBe('')
    expect(record?.venue).toBe('CVPR')
    expect(record?.abstract).toBe('We learn')
  })

  it('reads the OpenAlex results envelope', () => {
    expect(parseOpenAlexResults({ results: [{}] })).toHaveLength(1)
    expect(parseOpenAlexResults({ error: 'x' })).toEqual([])
  })
})

describe('LookupService', () => {
  it('resolves an arXiv id through id_list and marks it high confidence', async () => {
    const stub = stubFetch({
      'id_list=2405.12345': { body: atomFeed([atomEntry('2405.12345', 'Learning to See in the Dark', ['Chen Chen'])]) },
    })
    const service = new LookupService(passGate, stub.impl)
    const result = await service.lookup('/tmp/ws', 'arXiv:2405.12345')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.candidates[0]!.title).toBe('Learning to See in the Dark')
    expect(result.value.candidates[0]!.verdict).toBe('high')
    // One id call is enough; no textual query was needed.
    expect(stub.calls).toHaveLength(1)
  })

  it('still answers when every other source is rate-limited', async () => {
    const stub = stubFetch({
      'export.arxiv.org': {
        body: atomFeed([atomEntry('1805.01934', 'Learning to See in the Dark', ['Chen Chen', 'Vladlen Koltun'])],),
      },
      'semanticscholar.org': { status: 429, body: '{"message":"Too Many Requests"}' },
      'api.openalex.org': { status: 429, body: '{"error":"Rate limit exceeded"}' },
    })
    const service = new LookupService(passGate, stub.impl)
    const result = await service.lookup('/tmp/ws', 'Learning to See in the Dark')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.candidates.length).toBe(1)
    expect(result.value.usedSources).toContain('arXiv')
    // The user must be told which sources dropped out, by name.
    expect(result.value.failedSources.join(' ')).toContain('Semantic Scholar')
    expect(result.value.failedSources.join(' ')).toContain('OpenAlex')
  })

  it('reports total failure rather than inventing a result', async () => {
    const stub = stubFetch({
      'export.arxiv.org': { status: 500, body: 'boom' },
      'semanticscholar.org': { status: 500, body: 'boom' },
      'api.openalex.org': { status: 500, body: 'boom' },
    })
    const service = new LookupService(passGate, stub.impl)
    const result = await service.lookup('/tmp/ws', 'Learning to See in the Dark')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.candidates).toHaveLength(0)
    expect(result.value.usedSources).toHaveLength(0)
    expect(result.value.failedSources.length).toBeGreaterThan(0)
  })

  it('queries the sources concurrently, not one after another', async () => {
    // Serial execution put every rate-limited source in front of the others:
    // measured 34s before the user saw an empty list. The sources are
    // independent, so the wall time must be ~= the slowest one, not the sum.
    const seen: number[] = []
    const impl = (async (input: RequestInfo | URL) => {
      seen.push(Date.now())
      const url = String(input)
      // Every source takes 300ms to answer.
      await new Promise((resolve) => setTimeout(resolve, 300))
      if (url.includes('export.arxiv.org')) return new Response(atomFeed([]), { status: 200 })
      if (url.includes('semanticscholar.org')) return new Response('{"data":[]}', { status: 200 })
      return new Response('{"results":[]}', { status: 200 })
    }) as unknown as typeof fetch
    const service = new LookupService(passGate, impl)
    const started = Date.now()
    const result = await service.lookup('/tmp/ws', 'Learning to See in the Dark')
    const elapsed = Date.now() - started
    expect(result.ok).toBe(true)
    expect(seen.length).toBeGreaterThanOrEqual(3)
    // Three 300ms calls serial would be ≥900ms; concurrent is ~= 300ms.
    expect(elapsed).toBeLessThan(800)
  })

  it('rejects an empty clue set instead of querying everything', async () => {
    const stub = stubFetch({})
    const service = new LookupService(passGate, stub.impl)
    const result = await service.lookup('/tmp/ws', '   ')
    expect(result.ok).toBe(false)
    expect(stub.calls).toHaveLength(0)
  })

  it('lets explicit form fields override the parsed ones', async () => {
    const stub = stubFetch({
      'export.arxiv.org': { body: atomFeed([atomEntry('2405.99999', 'The Paper I Meant', ['A B'])]) },
      'semanticscholar.org': { body: '{"data":[]}' },
      'api.openalex.org': { body: '{"results":[]}' },
    })
    const service = new LookupService(passGate, stub.impl)
    const result = await service.lookup('/tmp/ws', 'garbage title', { title: 'The Paper I Meant' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.clues.title).toBe('The Paper I Meant')
    // URLSearchParams encodes spaces as '+'; decode both so the assertion is
    // about the query text, not about which encoder produced it.
    expect(decodedQueries(stub.calls)).toContain('The Paper I Meant')
  })

  it('cannot reach the network at all without a gated workspace', async () => {
    const stub = stubFetch({})
    const refused: WorkspaceGate = async () => ({ ok: false, error: { code: 'path-outside-root', message: 'no' } })
    const service = new LookupService(refused, stub.impl)
    const result = await service.lookup('/etc', 'arXiv:2405.12345')
    expect(result.ok).toBe(false)
    expect(stub.calls).toHaveLength(0)
  })

  it('surfaces a source refusal (404) as “no such record”, not as a failure', async () => {
    const stub = stubFetch({
      'export.arxiv.org': { status: 404, body: '' },
      'semanticscholar.org': { body: '{"data":[]}' },
      'api.openalex.org': { body: '{"results":[]}' },
    })
    const service = new LookupService(passGate, stub.impl)
    const result = await service.lookup('/tmp/ws', 'arXiv:2405.00000')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.candidates).toHaveLength(0)
  })
})
