/**
 * Recommender core tests: arXiv Atom parsing (entry split + field extraction),
 * search-query construction across the coarse→fine ladder, and the tmp/
 * download naming convention (short title + arXiv id).
 * @module dsh-reader/tests/recommend
 */

import { describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  arxivDateRange,
  atomAuthors,
  atomField,
  buildArxivSearch,
  coarseFilterPapers,
  coarsePhraseWords,
  describeEmptyRound,
  downloadTimeoutMs,
  fetchArxivCandidates,
  isAllowedPdfUrl,
  isPublicationTypePhrase,
  isTitleLikePhrase,
  looksLikeCompletePdf,
  paperFileName,
  parseTitlePicks,
  rareTitleTerms,
  sanitizeJsonLiterals,
  splitAtomEntries,
  wantsPublicationType,
} from '../src/host/recommend.ts'
import type { RecommendConfig } from '../src/core/types.ts'
import { MAX_SEED_TITLES } from '../src/core/seeds.ts'

const SAMPLE = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
<entry>
  <id>http://arxiv.org/abs/2607.12345v1</id>
  <title>GelStereo Tip: A <b>Spherical</b> Fingertip Visuotactile Sensor</title>
  <published>2026-07-01T10:00:00Z</published>
  <author><name>Alice</name></author>
  <author><name>Bob</name></author>
  <summary>We present a tactile fingertip sensor for dexterous manipulation.</summary>
  <link title="pdf" href="http://arxiv.org/pdf/2607.12345v1" rel="related" type="application/pdf"/>
</entry>
<entry>
  <id>http://arxiv.org/abs/2607.99999</id>
  <title>Unrelated title</title>
  <published>2026-07-02T00:00:00Z</published>
  <summary>x</summary>
</entry>
</feed>`

describe('arxiv atom parsing', () => {
  it('splits an Atom feed into entries', () => {
    const entries = splitAtomEntries(SAMPLE)
    expect(entries.length).toBe(2)
  })

  it('extracts fields and strips tags/entities', () => {
    const entries = splitAtomEntries(SAMPLE)
    const first = entries[0]
    expect(atomField(first, 'id').split('/abs/').pop()).toBe('2607.12345v1')
    expect(atomField(first, 'title')).toBe('GelStereo Tip: A Spherical Fingertip Visuotactile Sensor')
    expect(atomField(first, 'published')).toContain('2026-07-01')
    expect(atomField(first, 'author')).toBe('Alice')
  })
})

describe('arxiv query construction (loose rung — the recall net)', () => {
  it('ORs phrases and a single category, ANDs the groups', () => {
    expect(buildArxivSearch(['tactile sensor', 'policy'], ['cs.RO']))
      .toBe('((all:"tactile sensor" OR all:tactile) OR all:policy) AND cat:cs.RO')
  })

  it('boosts recall for long descriptive phrases by OR-ing their signal words', () => {
    expect(buildArxivSearch(['force/taxel arrays tactile sensing'], []))
      .toBe('(all:"force/taxel arrays tactile sensing" OR all:taxel OR all:tactile)')
  })

  it('drops generic domain words (force/sensing/model…) so recall boost stays tight', () => {
    expect(buildArxivSearch(['vision-based tactile sensing GelSight'], []))
      .toBe('(all:"vision-based tactile sensing GelSight" OR all:tactile OR all:gelsight)')
  })

  it('keeps single-word phrases as-is (no duplicated keyword OR)', () => {
    expect(buildArxivSearch(['GelSight'], ['cs.CV']))
      .toBe('all:GelSight AND cat:cs.CV')
  })

  it('ORs multiple categories so a broad selection never empties the result', () => {
    expect(buildArxivSearch(['tactile sensor'], ['cs.RO', 'cs.AI']))
      .toBe('(all:"tactile sensor" OR all:tactile) AND (cat:cs.RO OR cat:cs.AI)')
  })

  it('skips empty phrases', () => {
    expect(buildArxivSearch(['', '  '], [])).toBe('')
  })
})

/**
 * The coarse→fine ladder is the fix for "找回来的文章不对口".
 *
 * Measured against the live arXiv API for `tactile representation learning`:
 * the loose `all:` OR matches 71358 papers and date-sorting that pool returns
 * Gaussian-Splatting / sentiment-analysis papers; `medium` (signal words ANDed
 * in ti/abs) returns 238; `strict` (verbatim phrase in ti/abs) returns 19. The
 * three levels surface largely disjoint papers, which is why the round loop
 * walks them in order instead of widening the net.
 */
describe('coarse→fine recall ladder', () => {
  it('loose (the default) keeps the historical wide-OR shape', () => {
    expect(buildArxivSearch(['tactile representation learning'], [], false, 'loose'))
      .toBe('(all:"tactile representation learning" OR all:tactile OR all:representation)')
  })

  it('medium ANDs the signal words inside title/abstract — the generic word stops amplifying', () => {
    // `representation` alone used to pull in every ML paper; requiring `tactile`
    // alongside it is what makes the rung precise.
    expect(buildArxivSearch(['tactile representation learning'], ['cs.RO'], false, 'medium'))
      .toBe('(ti:tactile OR abs:tactile) AND (ti:representation OR abs:representation) AND cat:cs.RO')
  })

  it('strict requires the verbatim phrase in title/abstract', () => {
    expect(buildArxivSearch(['tactile representation learning'], [], false, 'strict'))
      .toBe('(ti:"tactile representation learning" OR abs:"tactile representation learning")')
  })

  it('detects a whole paper title, because titles cannot be ANDed', () => {
    // Measured: ANDing a full title's words returns 0-1 hits, since coinages
    // like `ViTacFormer` occur in exactly one record.
    expect(isTitleLikePhrase('ViTacFormer: Learning Cross-Modal Representation for Visuo-Tactile Dexterous Manipulation')).toBe(true)
    expect(isTitleLikePhrase('tactile representation learning')).toBe(false)
    expect(isTitleLikePhrase('GelSight')).toBe(false)
  })

  it('degrades the medium rung to a ti/abs-restricted query for a title-like phrase', () => {
    // Never `(...) AND (...)` over the coinages — that rung would return ~0 and
    // burn a scoring call on nothing.
    const query = buildArxivSearch(['ViTacFormer: Learning Cross-Modal Representation for Visuo-Tactile Dexterous Manipulation'], [], false, 'medium')
    expect(query).toContain('ti:"ViTacFormer: Learning Cross-Modal Representation for Visuo-Tactile Dexterous Manipulation"')
    expect(query).toContain('ti:vitacformer')
    expect(query).not.toContain(' AND ')
  })

  it('keeps the survey type filter ANDed at every rung', () => {
    for (const level of ['loose', 'medium', 'strict'] as const) {
      const query = buildArxivSearch(['tactile simulation', 'survey'], ['cs.RO'], false, level)
      expect(query).toContain('ti:survey')
      expect(query).not.toContain('all:survey')
      expect(query).toContain('cat:cs.RO')
    }
  })

  it('sends the rung and the sort order to arXiv, defaulting to relevance', async () => {
    const calls: string[] = []
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      calls.push(decodeURIComponent(String(input)).replace(/\+/g, ' '))
      return new Response('<?xml version="1.0"?><feed></feed>')
    }
    const base = { phrases: ['tactile representation learning'], categories: [], timeWindowDays: 90, maxCandidates: 10 }
    // Default rung is loose, but — the whole point — sorted by RELEVANCE, not
    // newest-first. Date-sorting this pool is what returned off-topic papers.
    await fetchArxivCandidates(base, undefined, fetchImpl as unknown as typeof fetch)
    expect(calls[0]).toContain('sortBy=relevance')
    expect(calls[0]).not.toContain('sortBy=submittedDate')
    expect(calls[0]).toContain('all:tactile')

    calls.length = 0
    await fetchArxivCandidates({ ...base, level: 'medium' }, undefined, fetchImpl as unknown as typeof fetch)
    expect(calls[0]).toContain('ti:tactile OR abs:tactile')
    expect(calls[0]).toContain('sortBy=relevance')

    calls.length = 0
    await fetchArxivCandidates({ ...base, level: 'strict', sortBy: 'submittedDate' }, undefined, fetchImpl as unknown as typeof fetch)
    expect(calls[0]).toContain('sortBy=submittedDate')
    expect(calls[0]).toContain('ti:"tactile representation learning"')
  })
})

/**
 * The time window has to be a HARD filter that coexists with relevance sorting.
 *
 * Measured: pushing `submittedDate:[…]` into the query plus `sortBy=relevance`
 * takes a `visuotactile world model` pool from 17077 → 1492 for a 90-day window
 * with the top hits unchanged, whereas date-sorting the same windowed query
 * returns pure noise. A client-side filter (the old behaviour) would spend
 * `max_results` on out-of-window papers first.
 */
describe('the time window is an arXiv-side hard filter', () => {
  it('builds the submittedDate range in arXiv’s own format', () => {
    const now = Date.UTC(2026, 8, 27) // 2026-09-27
    // The upper bound is the day's LAST minute: arXiv's range is inclusive, and
    // ending it at `<today>0000` silently dropped every paper submitted today.
    expect(arxivDateRange(90, now)).toBe('submittedDate:[202606290000 TO 202609272359]')
    expect(arxivDateRange(365, now)).toBe('submittedDate:[202509270000 TO 202609272359]')
  })

  it('emits no clause at all for 不限 (0) or a nonsense window', () => {
    expect(arxivDateRange(0)).toBe('')
    expect(arxivDateRange(-5)).toBe('')
    expect(arxivDateRange(Number.NaN)).toBe('')
  })

  it('ANDs the range into the query and keeps the relevance sort', async () => {
    const calls: string[] = []
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      calls.push(decodeURIComponent(String(input)).replace(/\+/g, ' '))
      return new Response('<?xml version="1.0"?><feed></feed>')
    }
    await fetchArxivCandidates(
      { phrases: ['tactile representation learning'], categories: ['cs.RO'], timeWindowDays: 90, maxCandidates: 10 },
      undefined,
      fetchImpl as unknown as typeof fetch,
    )
    expect(calls[0]).toContain('submittedDate:[')
    // hard filter AND relevance order must coexist
    expect(calls[0]).toContain(' AND submittedDate:[')
    expect(calls[0]).toContain('sortBy=relevance')

    calls.length = 0
    await fetchArxivCandidates(
      { phrases: ['tactile representation learning'], categories: ['cs.RO'], timeWindowDays: 0, maxCandidates: 10 },
      undefined,
      fetchImpl as unknown as typeof fetch,
    )
    expect(calls[0]).not.toContain('submittedDate:')
  })
})

describe('download naming', () => {
  it('builds the paper-inbox name: short title + arXiv id', () => {
    expect(paperFileName('GelStereo Tip: A Fingertip Visuotactile Sensor for Dexterous Hands', '2607.12345'))
      .toBe('gelstereo-tip-a-fingertip-visuotactile-sensor-2607.12345.pdf')
  })

  it('falls back to paper- when the title has no latin words', () => {
    expect(paperFileName('一篇只有中文标题的论文', '2607.54321'))
      .toBe('paper-2607.54321.pdf')
  })
})

describe('coarse HF filter', () => {
  const records = [
    { id: '2607.1', source: 'hf-daily' as const, title: 'GelStereo: A Fingertip Visuotactile Sensor', authors: '', published: '2026-07-01', abstract: 'Vision-based tactile sensing for dexterous manipulation.', absUrl: '', pdfUrl: '' },
    { id: '2607.2', source: 'hf-daily' as const, title: 'DREAM Technical Report', authors: '', published: '2026-07-02', abstract: 'An industrial recommender system.', absUrl: '', pdfUrl: '' },
    { id: '2607.3', source: 'hf-daily' as const, title: 'CyberFactory', authors: '', published: '2026-07-03', abstract: 'Scaling cyber security capabilities.', absUrl: '', pdfUrl: '' },
  ]

  it('splits phrases into lowercase topic words, dropping stopwords', () => {
    expect(coarsePhraseWords('vision-based tactile sensing GelSight')).toContain('tactile')
    expect(coarsePhraseWords('vision-based tactile sensing GelSight')).toContain('gelsight')
    expect(coarsePhraseWords('the of for tactile')).toEqual(['tactile'])
  })

  it('keeps papers matching any phrase word and drops the stream noise', () => {
    const kept = coarseFilterPapers(records, ['vision-based tactile sensing GelSight'])
    expect(kept.map((record) => record.id)).toContain('2607.1')
    expect(kept.map((record) => record.id)).not.toContain('2607.2')
    expect(kept.map((record) => record.id)).not.toContain('2607.3')
  })

  it('requires two distinct topic words, so one generic word no longer passes', () => {
    // Measured on the live feed: “any single word” let 29 of 50 daily papers
    // through for a tactile need — via `learning`, which says nothing about it.
    const daily = [
      { id: '2607.9', source: 'hf-daily' as const, title: 'Learning to Discover Interesting Mathematics', authors: '', published: '2026-07-09', abstract: 'A reinforcement learning setup for theorem discovery.', absUrl: '', pdfUrl: '' },
      { id: '2607.10', source: 'hf-daily' as const, title: 'Tactile Representation Learning for Robots', authors: '', published: '2026-07-10', abstract: 'We learn tactile representations from real contact data.', absUrl: '', pdfUrl: '' },
    ]
    const kept = coarseFilterPapers(daily, ['tactile representation learning'])
    expect(kept.map((record) => record.id)).toEqual(['2607.10'])
  })

  it('falls back to one word when nothing reaches two', () => {
    const only = [{ id: '2607.11', source: 'hf-daily' as const, title: 'GelSight Fingertips', authors: '', published: '2026-07-11', abstract: 'A sensor.', absUrl: '', pdfUrl: '' }]
    expect(coarseFilterPapers(only, ['tactile representation learning']).map((record) => record.id)).toEqual(['2607.11'])
  })

  it('returns everything when no phrases produce words', () => {
    expect(coarseFilterPapers(records, [])).toHaveLength(3)
    expect(coarseFilterPapers(records, ['the of and'])).toHaveLength(3)
  })

  it('falls back to the whole set so the model still gets a chance', () => {
    const kept = coarseFilterPapers(records, ['quantum computing entanglement'])
    expect(kept).toHaveLength(3)
  })
})

describe('arxiv sub-topic round-robin', () => {
  /** A fake Atom feed for one entry id with an echo of its own id. */
  function feed(props: Array<{ id: string; title: string }>): string {
    return `<?xml version="1.0"?><feed>${props.map((p) => `
<entry>
  <id>http://arxiv.org/abs/${p.id}</id>
  <title>${p.title}</title>
  <published>2026-07-01T00:00:00Z</published>
  <summary>tactile sensing and dexterous manipulation research.</summary>
</entry>`).join('')}</feed>`
  }

  it('queries each phrase as its own arXiv call and merges de-duped results', async () => {
    const calls: string[] = []
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      calls.push(url)
      if (url.includes('force')) return new Response(feed([{ id: '2607.101', title: 'Force Sensor Array for Dexterous Hands' }]))
      if (url.includes('gelsight')) return new Response(feed([
        { id: '2607.102', title: 'GelSight Fingertip for Robotic Manipulation' },
        // deliberately overlaps with the force topic to prove de-duping
        { id: '2607.101', title: 'Force Sensor Array for Dexterous Hands' },
      ]))
      return new Response(feed([]))
    }
    const result = await fetchArxivCandidates(
      { phrases: ['force sensor array', 'gelsight fingertip'], categories: [], timeWindowDays: 0, maxCandidates: 30 },
      undefined,
      fetchImpl as unknown as typeof fetch,
    )
    // Two separate calls, one per phrase.
    expect(calls.length).toBe(2)
    // Merged by id — the overlapping entry appears exactly once.
    expect(result.map((record) => record.id)).toEqual(['2607.101', '2607.102'])
    // Each call carries only its own phrase (spaces become + in the query).
    const squashed = (url: string): string => decodeURIComponent(url).replace(/\+/g, ' ')
    expect(squashed(calls[0])).toContain('force sensor array')
    expect(squashed(calls[1])).toContain('gelsight fingertip')
  })

  it('caps the merged result at maxCandidates', async () => {
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.includes('a')) return new Response(feed([{ id: '2607.201', title: 'A' }, { id: '2607.202', title: 'B' }]))
      return new Response(feed([{ id: '2607.203', title: 'C' }]))
    }
    const result = await fetchArxivCandidates(
      { phrases: ['alpha', 'beta'], categories: [], timeWindowDays: 0, maxCandidates: 2 },
      undefined,
      fetchImpl as unknown as typeof fetch,
    )
    expect(result.length).toBeLessThanOrEqual(2)
  })

  it('ANDs the survey filter into every topic query and never issues a bare all:survey', async () => {
    const calls: string[] = []
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      calls.push(decodeURIComponent(String(input)).replace(/\+/g, ' '))
      return new Response(feed([{ id: '2607.301', title: 'Tactile Simulation: A Review' }]))
    }
    await fetchArxivCandidates(
      {
        phrases: ['tactile simulation', 'tactile sensing', 'survey'],
        categories: ['cs.RO'],
        timeWindowDays: 0,
        maxCandidates: 20,
      },
      undefined,
      fetchImpl as unknown as typeof fetch,
    )
    // Two topic queries (the type word is not a sub-topic of its own)…
    expect(calls).toHaveLength(2)
    for (const url of calls) {
      expect(url).toContain('ti:survey')
      expect(url).not.toContain('all:survey')
      expect(url).toContain('cat:cs.RO')
    }
    expect(calls[0]).toContain('tactile simulation')
    expect(calls[1]).toContain('tactile sensing')
  })

  it('still finds surveys when the need is a type word alone', async () => {
    const calls: string[] = []
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      calls.push(decodeURIComponent(String(input)).replace(/\+/g, ' '))
      return new Response(feed([{ id: '2607.401', title: 'Tactile Sensing: A Survey' }]))
    }
    const result = await fetchArxivCandidates(
      { phrases: ['survey'], categories: ['cs.RO'], timeWindowDays: 0, maxCandidates: 8 },
      undefined,
      fetchImpl as unknown as typeof fetch,
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('ti:survey')
    expect(result.map((record) => record.id)).toEqual(['2607.401'])
  })
})

describe('arxiv precise-title anchor', () => {
  function feed(props: Array<{ id: string; title: string }>): string {
    return `<?xml version="1.0"?><feed>${props.map((p) => `
<entry>
  <id>http://arxiv.org/abs/${p.id}</id>
  <title>${p.title}</title>
  <published>2026-07-01T00:00:00Z</published>
  <summary>tactile sensing research.</summary>
</entry>`).join('')}</feed>`
  }

  it('anchors the exact title first + marks it isTarget, even when keyword recall drifts', async () => {
    const calls: string[] = []
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      calls.push(decodeURIComponent(url).replace(/\+/g, ' '))
      // The exact query is verbatim all:"..." with no OR'd keyword words.
      if (url.includes('%22V-JEPA')) {
        return new Response(feed([{ id: '2410.10282', title: 'V-JEPA 2: Self-Supervised Video Models Enable Understanding, Prediction and Planning' }]))
      }
      return new Response(feed([
        { id: '2608.99991', title: 'Some unrelated VLA paper' },
        { id: '2410.10282', title: 'V-JEPA 2: Self-Supervised Video Models ...' }, // also shows in broad recall
      ]))
    }
    const result = await fetchArxivCandidates(
      {
        phrases: ['video models planning'],
        categories: ['cs.CV'],
        timeWindowDays: 0,
        maxCandidates: 10,
        preciseTitle: 'V-JEPA 2: Self-Supervised Video Models Enable Understanding, Prediction and Planning',
      },
      undefined,
      fetchImpl as unknown as typeof fetch,
    )
    // Exact anchor query ran first (verbatim, no keyword OR).
    expect(calls[0]).toContain('all:"V-JEPA')
    // The target is present and flagged.
    const target = result.find((r) => r.id === '2410.10282')
    expect(target).toBeDefined()
    expect(target!.isTarget).toBe(true)
    // De-duped: the target appears once.
    expect(result.filter((r) => r.id === '2410.10282')).toHaveLength(1)
  })

  it('returns just the anchor when no keyword phrases are given', async () => {
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      if (String(input).includes('GelStereo')) {
        return new Response(feed([{ id: '2607.777', title: 'GelStereo Tip: A Spherical Fingertip Visuotactile Sensor' }]))
      }
      return new Response(feed([]))
    }
    const result = await fetchArxivCandidates(
      { phrases: [], categories: [], timeWindowDays: 0, maxCandidates: 5, preciseTitle: 'GelStereo Tip: A Spherical Fingertip Visuotactile Sensor' },
      undefined,
      fetchImpl as unknown as typeof fetch,
    )
    expect(result).toHaveLength(1)
    expect(result[0]?.id).toBe('2607.777')
    expect(result[0]?.isTarget).toBe(true)
  })
})
import { RecommendService } from '../src/host/recommend.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

/**
 * `parseRank` used to accept only a real JSON array, so the very common
 * "one bare object per line" reply silently produced zero scores and the run
 * ended with "no candidates". These lock in the tolerant shapes.
 */
describe('rank reply parsing (tolerant of non-array shapes)', () => {
  const svc = new RecommendService((async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate, {} as never)
  const parse = (raw: string): Array<{ i: number; score: number; reason: string }> =>
    (svc as unknown as { parseRank(raw: string, limit?: number): Array<{ i: number; score: number; reason: string }> })
      .parseRank(raw)
  const parseFull = (raw: string): Array<Record<string, unknown>> =>
    (svc as unknown as { parseRank(raw: string, reasonLimit?: number, summaryLimit?: number): Array<Record<string, unknown>> })
      .parseRank(raw, 220, 400)

  it('keeps line-delimited objects parseable when a reason holds a raw newline', () => {
    // The sanitizer rewrites the in-string newline (`json` becomes longer than
    // `raw`); the brace scanner indexed `json` but sliced `raw`, so every object
    // after that point failed to parse and its candidates came back `unscored`.
    const raw = '{"i":0,"score":91,"reason":"第一行\n第二行"}\n{"i":1,"score":72,"reason":"另一个"}'
    const rows = parse(raw)
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.score)).toEqual([91, 72])
  })

  it('reads the fit verdict and the overview alongside the score', () => {
    const raw = JSON.stringify([{
      i: 0,
      score: 91,
      verdict: 'high',
      reason: '做的是仿真到真机的触觉迁移，正对你的仿真需求；但不涉及力触数据生成。',
      summary: '提出一种把触觉仿真数据迁移到真实传感器的域随机化方法，在三个灵巧操作任务上把成功率提升了 20%。',
    }])
    const [row] = parseFull(raw)
    expect(row).toMatchObject({ i: 0, score: 91, verdict: 'high' })
    expect(String(row!.reason)).toContain('仿真到真机')
    expect(String(row!.summary)).toContain('域随机化')
  })

  it('accepts the aliases a chatty model may volunteer (fit / detail / overview)', () => {
    const [row] = parseFull(JSON.stringify([{ i: 2, score: 55, verdict: 'MEDIUM', fit: '同领域但只做静态触觉', overview: '综述类工作' }]))
    expect(row).toMatchObject({ i: 2, score: 55, verdict: 'medium', reason: '同领域但只做静态触觉', summary: '综述类工作' })
  })

  it('drops a junk verdict instead of forwarding it', () => {
    const [row] = parseFull(JSON.stringify([{ i: 0, score: 40, verdict: 'maybe', reason: 'x' }]))
    expect(row!.verdict).toBeUndefined()
  })

  it('leaves summary undefined when the reply has none (no empty-string noise)', () => {
    const [row] = parseFull(JSON.stringify([{ i: 0, score: 40, reason: 'x' }]))
    expect('summary' in row!).toBe(false)
  })

  it('asks the model for a verdict, a fit note and an overview, and keeps them', async () => {
    let seenSystem = ''
    const local = new RecommendService(
      (async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate,
      {
        completeText: async (options: { system: string }) => {
          seenSystem = options.system
          return JSON.stringify([{ i: 0, score: 88, verdict: 'high', reason: '正对口', summary: '一篇触觉仿真的综述' }])
        },
      } as never,
    )
    const scoreChunk = (local as unknown as {
      scoreChunk(need: string, candidates: unknown[], base: number, provider: string, model: string, opts: object): Promise<Array<Record<string, unknown>>>
    }).scoreChunk.bind(local)
    const rows = await scoreChunk('力触数据仿真', [{
      id: '2607.1', source: 'arxiv', title: 'T', authors: '', published: '2026-07-01', abstract: 'a', absUrl: 'u', pdfUrl: 'p',
    }], 0, 'p', 'm', {})
    expect(rows[0]).toMatchObject({ score: 88, verdict: 'high', reason: '正对口', summary: '一篇触觉仿真的综述' })
    // The rubric must ask for all three, otherwise the cards stay bare.
    expect(seenSystem).toContain('verdict')
    expect(seenSystem).toContain('summary')
    expect(seenSystem).toContain('契合度')
  })

  it('parses a plain JSON array (the shape the prompt asks for)', () => {
    expect(parse('[{"i":0,"score":85,"reason":"a"},{"i":1,"score":12,"reason":"b"}]'))
      .toEqual([{ i: 0, score: 85, reason: 'a' }, { i: 1, score: 12, reason: 'b' }])
  })

  it('parses line-delimited bare objects — the shape the model actually returns', () => {
    const raw = '{"i": 0, "score": 85, "reason": "高度契合"}\n{"i": 1, "score": 40, "reason": "沾边"}'
    expect(parse(raw)).toEqual([{ i: 0, score: 85, reason: '高度契合' }, { i: 1, score: 40, reason: '沾边' }])
  })

  it('parses a single bare object when the model only scores one candidate', () => {
    expect(parse('{"i": 1, "score": 95, "reason": "该论文是触觉仿真领域的综述"}'))
      .toEqual([{ i: 1, score: 95, reason: '该论文是触觉仿真领域的综述' }])
  })

  it('parses objects wrapped in prose or a code fence', () => {
    const raw = '好的，以下是评分：\n```json\n{"i":0,"score":70,"reason":"x"}\n{"i":1,"score":20,"reason":"y"}\n```'
    expect(parse(raw).map((r) => r.score)).toEqual([70, 20])
  })

  it('clamps out-of-range scores and drops entries without a usable index', () => {
    const raw = '{"i":0,"score":150,"reason":"x"}\n{"i":1,"score":-5,"reason":"y"}\n{"score":80,"reason":"no index"}'
    expect(parse(raw)).toEqual([{ i: 0, score: 100, reason: 'x' }, { i: 1, score: 0, reason: 'y' }])
  })

  it('survives braces and escaped quotes inside a reason string', () => {
    expect(parse('{"i":0,"score":60,"reason":"uses {FEM} contact models"}'))
      .toEqual([{ i: 0, score: 60, reason: 'uses {FEM} contact models' }])
    expect(parse('{"i":0,"score":77,"reason":"he said \\"ok\\" loudly"}')[0]?.score).toBe(77)
  })

  it('returns [] only when nothing scoreable is present', () => {
    expect(parse('我理解你的需求，但我需要更多信息。')).toEqual([])
    expect(parse('[]')).toEqual([])
  })

  it('falls back to object scanning when the array is malformed', () => {
    const raw = '[{"i":0,"score":88,"reason":"ok"},]\n{"i":2,"score":33,"reason":"later"}'
    expect(parse(raw).map((r) => r.i)).toContain(2)
  })
})

describe('translation survives a chatty model', () => {
  const gate = (async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate
  const translate = (svc: RecommendService, need: string): Promise<string[]> =>
    (svc as unknown as { translateQuery(need: string, provider: string, model: string, signal?: AbortSignal): Promise<string[]> })
      .translateQuery(need, 'p', 'm')

  it('extracts the phrases when the model answers cleanly', async () => {
    const svc = new RecommendService(gate, {
      completeText: async () => 'tactile simulation, multimodal fusion survey, visuotactile representation learning',
    } as never)
    expect(await translate(svc, '力触仿真')).toEqual([
      'tactile simulation', 'multimodal fusion survey', 'visuotactile representation learning',
    ])
  })

  it('strips numbering and quotes the model adds anyway', async () => {
    const svc = new RecommendService(gate, {
      completeText: async () => '1. "tactile simulation"\n2. "multimodal fusion survey"',
    } as never)
    expect(await translate(svc, '力触仿真')).toEqual(['tactile simulation', 'multimodal fusion survey'])
  })

  it('retries with a stricter prompt when the first reply is chat, then uses it', async () => {
    let calls = 0
    const svc = new RecommendService(gate, {
      completeText: async () => {
        calls += 1
        return calls === 1
          ? '我理解你的需求，但我需要更多信息。' // chat, not a translation
          : 'tactile data simulation, multimodal fusion'
      },
    } as never)
    expect(await translate(svc, '力触仿真')).toEqual(['tactile data simulation', 'multimodal fusion'])
    expect(calls).toBe(2)
  })

  it('falls back to the term map when both attempts are chat', async () => {
    const svc = new RecommendService(gate, { completeText: async () => '你好！我能帮你做什么？' } as never)
    const phrases = await translate(svc, '关于力触数据的仿真，或者多模态融合的综述或者工作')
    // Degrades to usable English search terms instead of blocking the search.
    expect(phrases.length).toBeGreaterThan(0)
    expect(phrases).toContain('tactile simulation')
    for (const phrase of phrases) expect(phrase).toMatch(/^[\x20-\x7E]+$/)
  })

  it('throws when even the term map has nothing to offer', async () => {
    const svc = new RecommendService(gate, { completeText: async () => '你好！' } as never)
    await expect(translate(svc, '量子色动力学中的渐近自由')).rejects.toThrow()
  })
})

describe('batch index matching', () => {
  const gate = (async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate
  const two = [
    { id: '2607.1', source: 'arxiv' as const, title: 'A', authors: '', published: '2026-07-01', abstract: 'x', absUrl: 'u', pdfUrl: 'p' },
    { id: '2607.2', source: 'arxiv' as const, title: 'B', authors: '', published: '2026-07-01', abstract: 'y', absUrl: 'u', pdfUrl: 'p' },
  ]
  const run = async (reply: string, base: number): Promise<{ rows: Array<{ score: number; reason: string }>; user: string }> => {
    let user = ''
    const svc = new RecommendService(gate, {
      completeText: async (options: { user: string }) => { user = options.user; return reply },
    } as never)
    const rows = await (svc as unknown as {
      scoreChunk(need: string, candidates: unknown[], base: number, provider: string, model: string, opts: object): Promise<Array<{ score: number; reason: string }>>
    }).scoreChunk('need', two, base, 'p', 'm', {})
    return { rows, user }
  }

  it('numbers every batch from 0 so the model can answer in kind', async () => {
    const { user } = await run('[{"i":0,"score":10},{"i":1,"score":20}]', 20)
    // The batch's absolute offset must NOT leak into the prompt: models renumber
    // from 0 regardless, and the old absolute matching then scored nothing.
    expect(user).toContain('\n0. ')
    expect(user).toContain('\n1. ')
    expect(user).not.toContain('\n20. ')
  })

  it('matches a from-zero reply even when the batch starts at base > 0', async () => {
    const { rows } = await run('[{"i":0,"score":91,"reason":"第一篇"},{"i":1,"score":42,"reason":"第二篇"}]', 20)
    expect(rows[0]).toMatchObject({ score: 91, reason: '第一篇' })
    expect(rows[1]).toMatchObject({ score: 42, reason: '第二篇' })
  })

  it('still understands a reply that echoes an absolute numbering', async () => {
    const { rows } = await run('[{"i":20,"score":91,"reason":"第一篇"},{"i":21,"score":42,"reason":"第二篇"}]', 20)
    expect(rows[0]).toMatchObject({ score: 91, reason: '第一篇' })
    expect(rows[1]).toMatchObject({ score: 42, reason: '第二篇' })
  })

  it('does not cross-assign when only part of a reply matches', async () => {
    // An absolute reply that omits index 20 must NOT be re-read as relative for
    // the rest (row i=1 mapped onto candidate 1 would silently swap papers).
    const { rows } = await run('[{"i":21,"score":42,"reason":"第二篇"}]', 20)
    expect(rows[0]).toMatchObject({ score: 0, unscored: true })
    expect(rows[1]).toMatchObject({ score: 42, reason: '第二篇' })
  })

  it('does not pay the model twice for the same paper when a supplement round re-fetches it', async () => {
    let calls = 0
    const pool = [
      { id: '2607.1', source: 'arxiv' as const, title: 'A', authors: '', published: '2026-07-01', abstract: 'x', absUrl: 'u', pdfUrl: 'p' },
      { id: '2607.2', source: 'arxiv' as const, title: 'B', authors: '', published: '2026-07-01', abstract: 'y', absUrl: 'u', pdfUrl: 'p' },
    ]
    // A temp recall dir keeps the test hermetic: recommend() marks surfaced ids
    // as seen, and the shared default store would make a second run of this very
    // test filter its own pool away.
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-dedupe-'))
    const svc = new RecommendService(gate, {
      completeText: async (options: { user: string }) => {
        calls += 1
        const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
        return JSON.stringify(indices.map((i) => ({ i, score: 55, reason: 'r', summary: 's' })))
      },
    } as never, storageDir)
    // Same two papers come back every round, and the target is unreachable, so
    // the auto-supplement loop runs both rounds.
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: { id: 'arxiv', label: 'arXiv', fetchCandidates: async () => pool },
    }
    const result = await svc.recommend('/ws', {
      query: 'tactile simulation',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 0,
      showCount: 8,
      autoTranslate: false,
      phrases: ['tactile simulation'],
      maxRounds: 2,
      supplementTarget: 30,
    }, { provider: 'p', model: 'm' })
    expect(result.candidates).toHaveLength(2)
    // One batch, once — not once per round.
    expect(calls).toBe(1)
    await rm(storageDir, { recursive: true, force: true })
  })
})

/**
 * The funnel replaced the ladder as the main recall path: pull a big pool
 * (free), screen it by title (cheap), then read abstracts only for the
 * survivors (expensive). Measured against live arXiv, the pool cost ~6s for
 * 1000 candidates and the title screen ~3.3k prompt tokens per 100 titles.
 */
describe('the funnel: big pool → title screen → abstract rank', () => {
  const funnelGate = (async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate

  interface Queried { level?: string; sortBy?: string; window: number; max: number }

  /**
   * Run one search against a stub source and a stub model, recording what each
   * stage was asked for. `titlePicks` decides what the title screen answers;
   * `poolPerCall` vs `unboundedPerCall` how many records a windowed vs an
   * unbounded fetch returns (so the "empty window widens" path is testable).
   */
  async function runFunnel(
    over: Partial<RecommendConfig> = {},
    opts: { poolPerCall?: number; unboundedPerCall?: number; titlePicks?: 'every5' | 'none'; titleFor?: (n: number) => string } = {},
  ): Promise<{ queries: Queried[]; titleCalls: string[]; rankCalls: string[]; result: Awaited<ReturnType<RecommendService['recommend']>> }> {
    const poolPerCall = opts.poolPerCall ?? 400
    const unboundedPerCall = opts.unboundedPerCall ?? poolPerCall
    const titleFor = opts.titleFor ?? ((n: number) => `Tactile Robot Paper ${n}`)
    const queries: Queried[] = []
    const titleCalls: string[] = []
    const rankCalls: string[] = []
    let seq = 0
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-funnel-'))
    const svc = new RecommendService(funnelGate, {
      completeText: async (options: { system: string; user: string }) => {
        // The title screen and the abstract ranker are told apart by their system
        // prompt — this is the seam that keeps the funnel honest in tests.
        if (options.system.includes('初筛')) {
          titleCalls.push(options.user)
          if (opts.titlePicks === 'none') return '[]'
          const count = [...options.user.matchAll(/^(\d+)\. /gm)].length
          const picks: number[] = []
          for (let i = 0; i < count; i += 5) picks.push(i)
          return JSON.stringify(picks)
        }
        rankCalls.push(options.user)
        const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
        return JSON.stringify(indices.map((i) => ({ i, score: 60, reason: 'r', summary: 's' })))
      },
    } as never, storageDir)
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: {
        id: 'arxiv',
        label: 'arXiv',
        fetchCandidates: async (query: { level?: string; sortBy?: string; timeWindowDays: number; maxCandidates: number }) => {
          queries.push({ level: query.level, sortBy: query.sortBy, window: query.timeWindowDays, max: query.maxCandidates })
          const count = query.timeWindowDays > 0 ? poolPerCall : unboundedPerCall
          return Array.from({ length: count }, () => {
            seq += 1
            return { id: `2607.${seq}`, source: 'arxiv' as const, title: titleFor(seq), authors: '', published: '2026-07-01', abstract: 'tactile representation learning for robots', absUrl: 'u', pdfUrl: 'p' }
          })
        },
      },
    }
    const result = await svc.recommend('/ws', {
      query: 'tactile representation learning',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 90,
      showCount: 8,
      autoTranslate: false,
      phrases: ['tactile representation learning'],
      ...over,
    }, { provider: 'p', model: 'm' })
    await rm(storageDir, { recursive: true, force: true })
    return { queries, titleCalls, rankCalls, result }
  }

  it('step 1 pulls the whole pool by RELEVANCE, restricted to the time window', async () => {
    const { queries, result } = await runFunnel()
    // Relevance-sorted is what makes a 1000-deep pool usable; the window rides
    // along as a hard filter (see `arxivDateRange`) instead of being ignored.
    expect(queries[0]).toMatchObject({ level: 'loose', sortBy: 'relevance', window: 90, max: 1000 })
    expect(result.pooled).toBe(400)
  })

  it('does not restrict when the window is 不限 (0)', async () => {
    const { queries } = await runFunnel({ timeWindowDays: 0 })
    expect(queries[0]!.window).toBe(0)
  })

  it('widens an empty window rather than dead-ending, and only when it is empty', async () => {
    // A window that returns nothing is a dead end; a small window is not — a
    // handful of hits must be honoured, or "近 7 天" would mean 不限 again.
    const empty = await runFunnel({ timeWindowDays: 7 }, { poolPerCall: 0, unboundedPerCall: 120 })
    expect(empty.queries.map((query) => query.window)).toEqual([7, 0])
    expect(empty.result.pooled).toBe(120)
    const small = await runFunnel({ timeWindowDays: 7 }, { poolPerCall: 25 })
    expect(small.queries).toHaveLength(1)
    expect(small.queries[0]!.window).toBe(7)
  })

  it('honours poolSize so the funnel mouth is configurable', async () => {
    const { queries } = await runFunnel({ poolSize: 300 })
    expect(queries[0]!.max).toBe(300)
    const { queries: large } = await runFunnel({ poolSize: 9999 })
    expect(large[0]!.max).toBe(2000)
  })

  it('every bias keeps the window; bias only picks the order inside it', async () => {
    const classic = await runFunnel({ bias: 'classic', supplementTarget: 200, maxRounds: 2 })
    expect(classic.queries.map((query) => query.level)).toEqual(['loose', 'medium', 'strict'])
    expect(classic.queries.every((query) => query.sortBy === 'relevance')).toBe(true)
    expect(classic.queries.every((query) => query.window === 90)).toBe(true)

    const recent = await runFunnel({ bias: 'recent', supplementTarget: 200, maxRounds: 2 })
    // The pool stays relevance-sorted (date-sorting it is the measured noise
    // source); only the finer rescue rungs go newest-first.
    expect(recent.queries[0]!.sortBy).toBe('relevance')
    expect(recent.queries.slice(1).every((query) => query.sortBy === 'submittedDate')).toBe(true)
    expect(recent.queries.every((query) => query.window === 90)).toBe(true)
  })

  it('step 2 screens titles in batches and only the survivors reach the abstract pass', async () => {
    const { titleCalls, rankCalls, result } = await runFunnel()
    // 400 titles / 100 per batch = 4 model calls, none of which carried an abstract.
    expect(titleCalls).toHaveLength(4)
    expect(titleCalls.every((call) => !call.includes('摘要'))).toBe(true)
    // The screen kept ≤ RANK_BUDGET candidates, so the expensive pass is bounded
    // no matter how big the pool was.
    expect(result.titlePicked).toBeLessThanOrEqual(120)
    const rankedCount = rankCalls.reduce((sum, call) => sum + [...call.matchAll(/^(\d+)\. /gm)].length, 0)
    expect(rankedCount).toBe(result.titlePicked)
  })

  it('skips the title screen when the pool is already small', async () => {
    const { titleCalls, rankCalls } = await runFunnel({ poolSize: 100 }, { poolPerCall: 60 })
    expect(titleCalls).toHaveLength(0)
    expect(rankCalls).toHaveLength(3)
  })

  it('the local safety net re-adds a pool-rare term the title screen skipped', async () => {
    // `gelsight` appears in 2 of 400 titles = 0.5% (< 10%) → rare → netted.
    // The model returns no picks at all, so only the net can save them.
    // `supplementTarget: 1` keeps the rescue rounds out of this assertion.
    const { result, rankCalls } = await runFunnel(
      { supplementTarget: 1 },
      { titlePicks: 'none', titleFor: (n) => (n === 7 || n === 9 ? `GelSight fingertip ${n}` : `Tactile Robot Paper ${n}`) },
    )
    expect(result.titlePicked).toBe(2)
    expect(rankCalls).toHaveLength(1)
    expect(rankCalls[0]).toContain('GelSight')
  })

  it('does not net a term that most of the pool already carries', async () => {
    // Every title carries `tactile` / `robot` / `paper`, so none of them
    // identifies a sub-topic — the net must stay empty rather than undoing the
    // model's decision for every paper it skipped.
    const { result } = await runFunnel()
    const modelPicks = 4 * Math.ceil(20) // 4 batches × every-5th of 100
    expect(result.titlePicked).toBe(modelPicks)
  })

  it('rareTitleTerms: query words are substring-matched, pool tokens are counted', () => {
    const record = (title: string) => ({ id: title, source: 'arxiv' as const, title, authors: '', published: '', abstract: '', absUrl: '', pdfUrl: '' })
    // 100 papers, 90 of which say "tactile", 2 of which say "gelsight".
    const pool = [
      ...Array.from({ length: 90 }, (_, i) => record(`Tactile Robot Paper ${i}`)),
      record('GelSight fingertip reconstruction'),
      record('GelSight tactile calibration'),
      ...Array.from({ length: 8 }, (_, i) => record(`Tactile manipulation study ${i}`)),
    ]
    const rare = rareTitleTerms(pool, ['tactile', 'representation'])
    expect(rare.has('gelsight')).toBe(true)     // pool token, 2/100
    expect(rare.has('fingertip')).toBe(true)    // pool token, 1/100
    expect(rare.has('tactile')).toBe(false)     // 92/100 — identifies nothing
    expect(rare.has('representation')).toBe(true) // query word absent from the pool
    expect(rare.has('robot')).toBe(false)       // 90/100
  })

  it('rescues with the finer rungs only when the funnel under-delivers', async () => {
    const happy = await runFunnel({ supplementTarget: 8 })
    // Enough survivors → the pool is the whole story, no rescue fetch at all.
    expect(happy.queries).toHaveLength(1)

    // Ask for more survivors than the funnel can produce → rescue rounds run.
    const rescued = await runFunnel({ supplementTarget: 200, maxRounds: 2, bias: 'classic' })
    expect(rescued.queries.map((query) => query.level)).toEqual(['loose', 'medium', 'strict'])
  })
})

describe('publication-type (survey) phrases become a title filter', () => {
  const gate2 = (async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate

  it('classifies survey-like phrases and ignores near-misses', () => {
    for (const phrase of ['survey', ' Survey ', 'review', 'survey paper', 'systematic review', '综述', '文献综述']) {
      expect(isPublicationTypePhrase(phrase), phrase).toBe(true)
    }
    for (const phrase of ['surveying', 'tactile survey methods', 'tactile simulation', '', 'overview of tactile sensing']) {
      expect(isPublicationTypePhrase(phrase), phrase).toBe(false)
    }
  })

  it('never ORs the type word into the topic group (the 10035-hit query)', () => {
    const query = buildArxivSearch(['tactile simulation', 'tactile sensing', 'survey'], ['cs.RO'])
    // The topic group stays topics-only…
    expect(query).toContain('(all:"tactile simulation"')
    expect(query).not.toContain('OR all:survey')
    // …and the type becomes an ANDed title filter.
    expect(query).toContain('(ti:survey OR ti:review OR ti:overview OR ti:tutorial)')
    expect(query.indexOf('ti:survey')).toBeGreaterThan(query.indexOf('all:tactile'))
    expect(query.endsWith('AND cat:cs.RO')).toBe(true)
  })

  it('still works when the need is ONLY a type word', () => {
    expect(buildArxivSearch(['survey'], ['cs.RO', 'cs.CV']))
      .toBe('(ti:survey OR ti:review OR ti:overview OR ti:tutorial) AND (cat:cs.RO OR cat:cs.CV)')
    expect(buildArxivSearch(['综述'], [])).toBe('(ti:survey OR ti:review OR ti:overview OR ti:tutorial)')
  })

  it('reports whether the phrase list asks for a survey', () => {
    expect(wantsPublicationType(['tactile simulation', 'survey'])).toBe(true)
    expect(wantsPublicationType(['tactile simulation'])).toBe(false)
  })

  it('tells the ranker that non-surveys must stay below the gate', async () => {
    let seenSystem = ''
    const svc = new RecommendService(gate2, {
      completeText: async (options: { system: string }) => {
        seenSystem = options.system
        return '[{"i":0,"score":80,"reason":"r","summary":"s"}]'
      },
    } as never)
    const scoreChunk = (svc as unknown as {
      scoreChunk(need: string, candidates: unknown[], base: number, provider: string, model: string, opts: object): Promise<unknown[]>
    }).scoreChunk.bind(svc)
    const papers = [{ id: '1', source: 'arxiv' as const, title: 'T', authors: '', published: '2026', abstract: 'a', absUrl: '', pdfUrl: '' }]
    await scoreChunk('力触的仿真的综述', papers, 0, 'p', 'm', { typeFilter: true })
    expect(seenSystem).toContain('综述 / Review 类文献')
    await scoreChunk('tactile simulation', papers, 0, 'p', 'm', {})
    expect(seenSystem).not.toContain('综述 / Review 类文献')
  })

  it('does not let a type word widen the HF Daily coarse gate', () => {
    const records = [
      { id: 'a', source: 'hf-daily' as const, title: 'A survey of something unrelated', authors: '', published: '', abstract: '', absUrl: '', pdfUrl: '' },
      { id: 'b', source: 'hf-daily' as const, title: 'Tactile simulation for dexterous hands', authors: '', published: '', abstract: '', absUrl: '', pdfUrl: '' },
    ]
    expect(coarseFilterPapers(records, ['tactile simulation', 'survey']).map((record) => record.id)).toEqual(['b'])
  })
})

describe('a dead batch never invents scores', () => {
  const candidates20 = Array.from({ length: 20 }, (_, i) => ({
    id: `2607.${i}`, source: 'arxiv' as const, title: `T${i}`, authors: '', published: '2026-07-01',
    abstract: 'a', absUrl: '', pdfUrl: '',
  }))
  const scoreChunkOf = (svc: RecommendService) =>
    (svc as unknown as {
      scoreChunk(need: string, candidates: unknown[], base: number, provider: string, model: string, opts: object): Promise<Array<{ id: string; score: number; reason: string; unscored?: boolean }>>
    }).scoreChunk.bind(svc)

  it('marks every candidate unscored instead of fabricating 50-i scores', async () => {
    let calls = 0
    const svc = new RecommendService((async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate, {
      completeText: async () => { calls += 1; return 'no json here at all' },
    } as never)
    const rows = await scoreChunkOf(svc)('need', candidates20, 0, 'p', 'm', {})
    expect(rows).toHaveLength(20)
    for (const row of rows) {
      // The old code returned 31..50 here: unexplaned papers that outranked
      // honest model scores and looked like real recommendations.
      expect(row.score).toBe(0)
      expect(row.reason).toBe('')
      expect(row.unscored).toBe(true)
    }
    // The batch was retried once before being written off.
    expect(calls).toBe(2)
  })

  it('retries the batch once and keeps the scores when the retry answers', async () => {
    let calls = 0
    const svc = new RecommendService((async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate, {
      completeText: async () => {
        calls += 1
        return calls === 1
          ? '' // gateway empty response
          : JSON.stringify([{ i: 0, score: 77, verdict: 'high', reason: '正对口', summary: '简介' }])
      },
    } as never)
    const rows = await scoreChunkOf(svc)('need', candidates20.slice(0, 1), 0, 'p', 'm', {})
    expect(calls).toBe(2)
    expect(rows[0]).toMatchObject({ score: 77, reason: '正对口', summary: '简介', verdict: 'high' })
    expect(rows[0]!.unscored).toBeUndefined()
  })

  it('fails loudly when the model scores nothing at all', async () => {
    const svc = new RecommendService((async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate, {
      completeText: async () => '',
    } as never)
    // Stand in for the arXiv source so the run reaches the ranking phase.
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: { id: 'arxiv', label: 'arXiv', fetchCandidates: async () => candidates20.slice(0, 3) },
    }
    await expect(svc.recommend('/ws', {
      query: 'tactile simulation',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 0,
      showCount: 5,
      autoTranslate: false,
      phrases: ['tactile simulation'],
      maxRounds: 1,
    }, { provider: 'p', model: 'm' })).rejects.toThrow(/未返回可解析的评分|没有返回任何可用评分/)
  })
})

describe('sanitizeJsonLiterals', () => {
  it('escapes raw control characters inside string literals only', () => {
    const raw = '[{"i":0,"summary":"line one\nline two","score":50}]'
    const parsed = JSON.parse(sanitizeJsonLiterals(raw)) as Array<{ summary: string }>
    expect(parsed[0]!.summary).toBe('line one\nline two')
  })

  it('leaves structure newlines and escaped quotes alone', () => {
    const raw = '[\n{"i":0,"reason":"he said \\"hi\\""},\n{"i":1}\n]'
    expect(JSON.parse(sanitizeJsonLiterals(raw))).toHaveLength(2)
  })

  it('repairs a tab too', () => {
    const raw = '[{"i":0,"summary":"a\tb"}]'
    expect((JSON.parse(sanitizeJsonLiterals(raw)) as Array<{ summary: string }>)[0]!.summary).toBe('a\tb')
  })
})

describe('reasoning effort reaches the model calls', () => {
  const gate = (async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate
  const translateWith = (svc: RecommendService, need: string, signal: AbortSignal | undefined, effort?: string): Promise<string[]> =>
    (svc as unknown as { translateQuery(need: string, provider: string, model: string, signal?: AbortSignal, reasoningEffort?: string): Promise<string[]> })
      .translateQuery(need, 'ustc', 'deepseek-flash', signal, effort)

  it('forwards the panel pick to the translation call', async () => {
    const seen: Array<string | undefined> = []
    const svc = new RecommendService(gate, {
      completeText: async (options: { system: string; reasoningEffort?: string }) => {
        seen.push(options.reasoningEffort)
        return 'tactile simulation, multimodal fusion survey'
      },
    } as never)
    expect(await translateWith(svc, '力触仿真', undefined, 'high')).toEqual(['tactile simulation', 'multimodal fusion survey'])
    expect(seen).toEqual(['high'])
  })

  it('omits the effort when the panel says "follow default"', async () => {
    // An empty / unknown effort makes the school gateway answer 400, so it must
    // never be forwarded as a value.
    const seen: Array<string | undefined> = []
    const svc = new RecommendService(gate, {
      completeText: async (options: { system: string; reasoningEffort?: string }) => {
        seen.push(options.reasoningEffort)
        return 'tactile simulation'
      },
    } as never)
    await translateWith(svc, '力触仿真', undefined, undefined)
    await translateWith(svc, '力触仿真', undefined, '')
    expect(seen).toEqual([undefined, undefined])
  })

  it('forwards the panel pick to the analysis call', async () => {
    const seen: Array<string | undefined> = []
    const svc = new RecommendService(gate, {
      completeText: async (options: { system: string; reasoningEffort?: string }) => {
        seen.push(options.reasoningEffort)
        return '## 背景\n...'
      },
    } as never)
    await svc.analyze({ title: 'T', abstract: 'A' }, { provider: 'ustc', model: 'deepseek-flash', reasoningEffort: 'low' })
    await svc.analyze({ title: 'T', abstract: 'A' }, { provider: 'ustc', model: 'deepseek-flash' })
    expect(seen).toEqual(['low', undefined])
  })
})

describe('analyze step', () => {
  it('builds a template-dimension prompt and streams the analysis back', async () => {
    let seenSystem = ''
    const fakeLlm = {
      completeText: async (opts: { system: string; user: string }) => {
        seenSystem = opts.system
        return '## 背景\n...\n## 启发\n...'
      },
    }
    const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })
    const svc = new RecommendService(gate, fakeLlm as never)
    const out = await svc.analyze(
      { title: 'T', abstract: 'A tactile sensor for dexterous hands.', published: '2026' },
      { provider: 'p', model: 'm' },
    )
    expect(out.text).toContain('## 背景')
    // prompt covers all 8 template dimensions
    for (const dim of ['背景', '动机', '进展', '原理方法', '实验', '贡献', '局限', '启发']) {
      expect(seenSystem).toContain(`【${dim}】`)
    }
    // single-template narrowing only includes that dimension
    const one = await svc.analyze(
      { title: 'T', abstract: 'A' },
      { provider: 'p', model: 'm', template: 'method' },
    )
    let seenOne = ''
    const fake2 = { completeText: async (o: { system: string }) => { seenOne = o.system; return 'x' } }
    const svc2 = new RecommendService(gate, fake2 as never)
    await svc2.analyze({ title: 'T', abstract: 'A' }, { provider: 'p', model: 'm', template: 'method' })
    expect(seenOne).toContain('【原理方法】')
    expect(seenOne).not.toContain('【启发】')
  })
})

describe('empty-result diagnosis', () => {
  const base = { pooled: 0, fetched: 0, enteredRank: 0, unscored: 0, phrases: ['tactile simulation'], windowDays: 0, failedSources: [] }

  it('names the time window when it produced nothing', () => {
    expect(describeEmptyRound({ ...base, windowDays: 7 })).toContain('近 7 天')
  })

  it('points at the seen-list when every fetched paper was already shown', () => {
    // `fetched > 0` with an empty pool means the recall ate them, not the query:
    // telling the user to widen the window would send them in circles.
    const message = describeEmptyRound({ ...base, fetched: 120 })
    expect(message).toContain('重置已见记录')
    expect(message).not.toContain('时间窗')
  })

  it('names the dead source before blaming the query', () => {
    const message = describeEmptyRound({ ...base, failedSources: ['Hugging Face Daily'] })
    expect(message).toContain('Hugging Face Daily')
    expect(message).not.toContain('模型')
  })

  it('blames the title screen when the pool was not empty but nothing entered ranking', () => {
    const message = describeEmptyRound({ ...base, pooled: 400 })
    expect(message).toContain('标题初筛')
    expect(message).toContain('400')
    expect(message).not.toContain('空响应')
  })

  it('blames the model only when candidates really reached it', () => {
    expect(describeEmptyRound({ ...base, pooled: 400, enteredRank: 120, unscored: 120 })).toContain('空响应')
    expect(describeEmptyRound({ ...base, pooled: 400, enteredRank: 120 })).toContain('没有返回任何可用评分')
  })
})

describe('a source that failed is not re-fetched on every funnel round', () => {
  const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

  /** An empty pool makes the funnel run the main pass plus both rescue rungs. */
  const config: RecommendConfig = {
    query: 'tactile simulation',
    sources: ['arxiv', 'hf-daily'],
    categories: [],
    timeWindowDays: 0,
    showCount: 8,
    autoTranslate: false,
    phrases: ['tactile simulation'],
    maxRounds: 2,
    supplementTarget: 30,
  }

  it('asks a dead source exactly once and still reports it by label', async () => {
    const calls = { arxiv: 0, hf: 0 }
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-failsrc-'))
    const svc = new RecommendService(gate, { completeText: (async () => '[]') } as never, storageDir)
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: {
        id: 'arxiv',
        label: 'arXiv',
        fetchCandidates: async () => { calls.arxiv += 1; return [] },
      },
      'hf-daily': {
        id: 'hf-daily',
        label: 'Hugging Face Daily',
        fetchCandidates: async () => { calls.hf += 1; throw new Error('tunnel down') },
      },
    }
    // The failure is surfaced to the user by label, not by internal id.
    await expect(svc.recommend('/ws-src', config, { provider: 'p', model: 'm' }))
      .rejects.toThrow(/Hugging Face Daily/)
    // Three fetch rounds ran (loose + medium + strict); the dead source must not
    // have been waited on again in any of them.
    expect(calls.arxiv).toBe(3)
    expect(calls.hf).toBe(1)
    await rm(storageDir, { recursive: true, force: true })
  })
})

describe('the seen-list only remembers what was shown', () => {
  it('marks showCount candidates, not the whole ranked tail', async () => {
    const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })
    const pool = Array.from({ length: 40 }, (_, i) => ({
      id: `2607.${i + 1}`,
      source: 'arxiv' as const,
      title: `Tactile Paper ${i + 1}`,
      authors: '',
      published: '2026-07-01',
      abstract: 'tactile simulation',
      absUrl: 'u',
      pdfUrl: 'p',
    }))
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-seen-'))
    const svc = new RecommendService(gate, {
      completeText: async (options: { user: string }) => {
        const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
        return JSON.stringify(indices.map((i) => ({ i, score: 60, reason: 'r', summary: 's' })))
      },
    } as never, storageDir)
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: { id: 'arxiv', label: 'arXiv', fetchCandidates: async () => pool },
    }
    const result = await svc.recommend('/ws-seen', {
      query: 'tactile simulation',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 0,
      showCount: 5,
      autoTranslate: false,
      phrases: ['tactile simulation'],
    }, { provider: 'p', model: 'm' })
    expect(result.candidates).toHaveLength(5)
    // 40 candidates were ranked and 30 passed the gate, but only the 5 shown may
    // be retired — anything else silently swallows papers the user never saw.
    const file = (await readdir(storageDir)).find((name) => name.startsWith('recommend-'))
    expect(file).toBeDefined()
    const recall = JSON.parse(await readFile(join(storageDir, file as string), 'utf8')) as { visitedIds: string[] }
    expect(recall.visitedIds).toHaveLength(5)
    await rm(storageDir, { recursive: true, force: true })
  })
})

describe('a dead batch is not paid for twice across funnel rounds', () => {
  it('does not re-rank candidates that already came back unscored', async () => {
    const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })
    const pool = [
      { id: '2607.1', source: 'arxiv' as const, title: 'A', authors: '', published: '2026-07-01', abstract: 'x', absUrl: 'u', pdfUrl: 'p' },
      { id: '2607.2', source: 'arxiv' as const, title: 'B', authors: '', published: '2026-07-01', abstract: 'y', absUrl: 'u', pdfUrl: 'p' },
    ]
    let calls = 0
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-unscored-'))
    const svc = new RecommendService(gate, {
      // The gateway's empty reply: never parseable, so every batch is unscored.
      completeText: async () => { calls += 1; return '' },
    } as never, storageDir)
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: { id: 'arxiv', label: 'arXiv', fetchCandidates: async () => pool },
    }
    await expect(svc.recommend('/ws-unscored', {
      query: 'tactile simulation',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 0,
      showCount: 8,
      autoTranslate: false,
      phrases: ['tactile simulation'],
      maxRounds: 2,
      supplementTarget: 30,
    }, { provider: 'p', model: 'm' })).rejects.toThrow(/空响应/)
    // One batch, retried once inside scoreChunk — the rescue rungs re-fetch the
    // same two papers but must not pay the model for them a second time.
    expect(calls).toBe(2)
    await rm(storageDir, { recursive: true, force: true })
  })
})

describe('the merged list is ordered by score across rounds', () => {
  /**
   * Each `rank()` sorts its own batch, and `scoredById` merges the main round and
   * the rescue rungs in arrival order — so the final list used to be “main round,
   * then rescue”. A high-scoring rescue find could be cut by `showCount` while a
   * low-scoring main-round row stayed.
   */
  it('puts a 95-point rescue find ahead of 40-point main-round rows', async () => {
    const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })
    const main = Array.from({ length: 3 }, (_, i) => ({
      id: `main${i + 1}`,
      source: 'arxiv' as const,
      title: `Main Paper ${i + 1}`,
      authors: '',
      published: '2026-07-01',
      abstract: 'tactile simulation',
      absUrl: 'u',
      pdfUrl: 'p',
    }))
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-order-'))
    const svc = new RecommendService(gate, {
      completeText: async (options: { user: string }) => {
        const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
        const score = options.user.includes('Rescue Paper') ? 95 : 40
        return JSON.stringify(indices.map((i) => ({ i, score, reason: 'r', summary: 's' })))
      },
    } as never, storageDir)
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: {
        id: 'arxiv',
        label: 'arXiv',
        fetchCandidates: async (query: { level?: string }) => (query.level === 'loose'
          ? main
          : [{ id: 'rescue', source: 'arxiv' as const, title: 'Rescue Paper', authors: '', published: '2026-07-01', abstract: 'tactile simulation', absUrl: 'u', pdfUrl: 'p' }]),
      },
    }
    const result = await svc.recommend('/ws-order', {
      query: 'tactile simulation',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 0,
      showCount: 2,
      autoTranslate: false,
      phrases: ['tactile simulation'],
      maxRounds: 1,
      supplementTarget: 5,
    }, { provider: 'p', model: 'm' })
    expect(result.candidates.map((candidate) => candidate.id)).toEqual(['rescue', 'main1'])
    await rm(storageDir, { recursive: true, force: true })
  })
})

describe('recall bookkeeping', () => {
  const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

  it('merges one round into the file instead of overwriting it', async () => {
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-recall-'))
    const svc = new RecommendService(gate, {} as never, storageDir)
    const store = svc as unknown as {
      saveRecall(cwd: string, recall: { visitedIds: string[] }, generation: number): Promise<void>
      loadRecall(cwd: string): Promise<{ visitedIds: string[] }>
    }
    await store.saveRecall('/ws-recall', { visitedIds: ['a'] }, 0)
    await store.saveRecall('/ws-recall', { visitedIds: ['b'] }, 0)
    expect((await store.loadRecall('/ws-recall')).visitedIds).toEqual(['a', 'b'])
    await rm(storageDir, { recursive: true, force: true })
  })

  it('does not resurrect ids a mid-run reset cleared', async () => {
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-recall-reset-'))
    const svc = new RecommendService(gate, {} as never, storageDir)
    const store = svc as unknown as {
      saveRecall(cwd: string, recall: { visitedIds: string[] }, generation: number): Promise<void>
      loadRecall(cwd: string): Promise<{ visitedIds: string[] }>
    }
    await store.saveRecall('/ws-reset', { visitedIds: ['old'] }, 0)
    await svc.resetRecall('/ws-reset')
    // A run that started before the reset carries generation 0 and must not merge.
    await store.saveRecall('/ws-reset', { visitedIds: ['fresh'] }, 0)
    expect((await store.loadRecall('/ws-reset')).visitedIds).toEqual(['fresh'])
    await rm(storageDir, { recursive: true, force: true })
  })

  it('still merges after the run re-reads the bumped generation', async () => {
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-recall-gen-'))
    const svc = new RecommendService(gate, {} as never, storageDir)
    const store = svc as unknown as {
      saveRecall(cwd: string, recall: { visitedIds: string[] }, generation: number): Promise<void>
      loadRecall(cwd: string): Promise<{ visitedIds: string[] }>
    }
    await svc.resetRecall('/ws-gen')
    await store.saveRecall('/ws-gen', { visitedIds: ['one'] }, 1)
    await store.saveRecall('/ws-gen', { visitedIds: ['two'] }, 1)
    expect((await store.loadRecall('/ws-gen')).visitedIds).toEqual(['one', 'two'])
    await rm(storageDir, { recursive: true, force: true })
  })
})

describe('download safety', () => {
  it('sanitizes the id so a path can never escape tmp/', () => {
    expect(paperFileName('Paper', 'x/../../知识库/pwn')).toBe('paper-x_.._.._pwn.pdf')
    expect(paperFileName('Paper', '..')).toBe('paper-unknown.pdf')
    // A normal arXiv id is untouched.
    expect(paperFileName('GelStereo Tip', '2607.12345v1')).toBe('gelstereo-tip-2607.12345v1.pdf')
  })

  it('only accepts https URLs on the sources this reader talks to', () => {
    expect(isAllowedPdfUrl('https://arxiv.org/pdf/2607.1')).toBe(true)
    expect(isAllowedPdfUrl('https://huggingface.co/x.pdf')).toBe(true)
    expect(isAllowedPdfUrl('https://pdfs.semanticscholar.org/a.pdf')).toBe(true)
    expect(isAllowedPdfUrl('http://arxiv.org/pdf/2607.1')).toBe(false)
    expect(isAllowedPdfUrl('https://127.0.0.1:8080/secret')).toBe(false)
    expect(isAllowedPdfUrl('https://arxiv.org.evil.test/x.pdf')).toBe(false)
    expect(isAllowedPdfUrl('file:///etc/passwd')).toBe(false)
    expect(isAllowedPdfUrl('not a url')).toBe(false)
  })
})

describe('arxiv authors', () => {
  it('collects every author of an entry, not just the first', () => {
    const entry = `<entry><author><name>Alice</name></author><author><name>Bob</name></author><author><name>Carol</name></author></entry>`
    expect(atomAuthors(entry)).toBe('Alice, Bob, Carol')
    expect(atomAuthors('<entry></entry>')).toBe('')
  })
})

describe('a survey hunt widens its rescue window', () => {
  const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

  it('uses at least a 3-year window on the rescue rungs but keeps the user window on the pool', async () => {
    const windows: Array<{ level?: string; window: number }> = []
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-survey-'))
    const svc = new RecommendService(gate, {
      completeText: async (options: { system: string; user: string }) => {
        if (options.system.includes('初筛')) return '[]'
        const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
        return JSON.stringify(indices.map((i) => ({ i, score: 10, reason: 'r', summary: 's' })))
      },
    } as never, storageDir)
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: {
        id: 'arxiv',
        label: 'arXiv',
        fetchCandidates: async (query: { level?: string; timeWindowDays: number }) => {
          windows.push({ level: query.level, window: query.timeWindowDays })
          return [{
            id: `x${windows.length}`,
            source: 'arxiv' as const,
            title: 'A Survey of Tactile Simulation',
            authors: '',
            published: '2026-07-01',
            abstract: 'tactile simulation survey',
            absUrl: 'u',
            pdfUrl: 'p',
          }]
        },
      },
    }
    await svc.recommend('/ws-survey', {
      query: '触觉仿真 综述',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 90,
      showCount: 8,
      autoTranslate: false,
      phrases: ['tactile simulation', 'survey'],
      maxRounds: 2,
      supplementTarget: 30,
    }, { provider: 'p', model: 'm' }).catch(() => undefined)
    expect(windows.find((query) => query.level === 'loose')!.window).toBe(90)
    const rescue = windows.filter((query) => query.level !== 'loose')
    expect(rescue.length).toBeGreaterThan(0)
    expect(rescue.every((query) => query.window >= 1095)).toBe(true)
    await rm(storageDir, { recursive: true, force: true })
  })
})

describe('marking what the library already owns', () => {
  const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

  it('flags a candidate whose arXiv id is already on disk, and only that one', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'dsh-reader-lib-'))
    await mkdir(join(workspace, 'library', 'tmp'), { recursive: true })
    await mkdir(join(workspace, 'library', '正式', '触觉'), { recursive: true })
    await writeFile(join(workspace, 'library', 'tmp', 'gelstereo-tip-2607.12345.pdf'), '%PDF-1.4')
    // A hand-filed copy (no id in the name) must be found by its title too.
    await writeFile(
      join(workspace, 'library', '正式', '触觉', 'TacForeSight A Tactile World Model.pdf'),
      '%PDF-1.4',
    )
    // The library's own trash is not part of "already owned".
    await mkdir(join(workspace, 'library', '.trash'), { recursive: true })
    await writeFile(join(workspace, 'library', '.trash', 'deleted-2607.33333.pdf'), '%PDF-1.4')

    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-lib-store-'))
    const records = [
      { id: '2607.12345', source: 'arxiv' as const, title: 'GelStereo Tip', authors: '', published: '2026-07-01', abstract: 'tactile simulation', absUrl: 'u', pdfUrl: 'p' },
      { id: '2607.22222', source: 'arxiv' as const, title: 'TacForeSight: A Tactile World Model', authors: '', published: '2026-07-02', abstract: 'tactile simulation', absUrl: 'u', pdfUrl: 'p' },
      { id: '2607.33333', source: 'arxiv' as const, title: 'Deleted Paper', authors: '', published: '2026-07-03', abstract: 'tactile simulation', absUrl: 'u', pdfUrl: 'p' },
    ]
    const svc = new RecommendService(gate, {
      completeText: async (options: { user: string }) => {
        const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
        return JSON.stringify(indices.map((i) => ({ i, score: 60, reason: 'r', summary: 's' })))
      },
    } as never, storageDir)
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: { id: 'arxiv', label: 'arXiv', fetchCandidates: async () => records },
    }
    const result = await svc.recommend(workspace, {
      query: 'tactile simulation',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 0,
      showCount: 8,
      autoTranslate: false,
      phrases: ['tactile simulation'],
    }, { provider: 'p', model: 'm' })

    const byId = new Map(result.candidates.map((candidate) => [candidate.id, candidate]))
    expect(byId.get('2607.12345')?.inLibrary).toBe('tmp/gelstereo-tip-2607.12345.pdf')
    expect(byId.get('2607.22222')?.inLibrary).toBe('正式/触觉/TacForeSight A Tactile World Model.pdf')
    // The copy in .trash does not count as owned.
    expect(byId.get('2607.33333')?.inLibrary).toBeUndefined()

    await rm(workspace, { recursive: true, force: true })
    await rm(storageDir, { recursive: true, force: true })
  })
})

describe('read papers as search seeds', () => {
  const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

  /** Run one search with a stub source that records the phrases it was handed. */
  async function runWithSeeds(seedTitles: string[]): Promise<{ recallPhrases: string[][]; systems: string[]; result: Awaited<ReturnType<RecommendService['recommend']>> }> {
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-seeds-'))
    const recallPhrases: string[][] = []
    const systems: string[] = []
    const svc = new RecommendService(gate, {
      completeText: async (options: { system: string; user: string }) => {
        systems.push(options.system)
        const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
        return JSON.stringify(indices.map((i) => ({ i, score: 60, reason: 'r', summary: 's' })))
      },
    } as never, storageDir)
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = {
      arxiv: {
        id: 'arxiv',
        label: 'arXiv',
        fetchCandidates: async (query: { phrases: string[] }) => {
          recallPhrases.push([...query.phrases])
          return [{
            id: '2607.77777',
            source: 'arxiv' as const,
            title: 'A New Tactile Paper',
            authors: '',
            published: '2026-07-01',
            abstract: 'tactile simulation',
            absUrl: 'u',
            pdfUrl: 'p',
          }]
        },
      },
    }
    const result = await svc.recommend('/ws-seeds', {
      query: 'tactile simulation',
      sources: ['arxiv'],
      categories: [],
      timeWindowDays: 0,
      showCount: 5,
      autoTranslate: false,
      phrases: ['tactile simulation'],
      ...(seedTitles.length > 0 ? { seedTitles } : {}),
    }, { provider: 'p', model: 'm' })
    await rm(storageDir, { recursive: true, force: true })
    return { recallPhrases, systems, result }
  }

  it('adds the seeds to the recall and to the ranker, but not to the reported phrases', async () => {
    const { recallPhrases, systems, result } = await runWithSeeds([
      'GelStereo Spherical Fingertip Sensor',
      'TacForeSight Tactile World Model',
    ])
    // The recall covers the directions the user actually reads…
    expect(recallPhrases[0]).toContain('tactile simulation')
    expect(recallPhrases[0]).toContain('GelStereo Spherical Fingertip Sensor')
    expect(recallPhrases[0]).toContain('TacForeSight Tactile World Model')
    // …but the echoed “本次检索词” stays what the user typed (seed titles come
    // from file names and would read as noise there).
    expect(result.phrases).toEqual(['tactile simulation'])
    // The ranker is told they are reference work, not topics.
    expect(systems.some((system) => system.includes('参考工作') && system.includes('GelStereo'))).toBe(true)
  })

  it('caps how many seeds reach the recall', async () => {
    const { recallPhrases, systems } = await runWithSeeds(['s1 paper', 's2 paper', 's3 paper', 's4 paper'])
    expect(recallPhrases[0]).toHaveLength(1 + MAX_SEED_TITLES)
    // Sanitized entries only: the capped-out title never reaches the prompt.
    expect(systems.some((system) => system.includes('s4 paper'))).toBe(false)
  })

  it('changes nothing when no seed is given', async () => {
    const { recallPhrases, systems } = await runWithSeeds([])
    expect(recallPhrases[0]).toEqual(['tactile simulation'])
    expect(systems.some((system) => system.includes('参考工作'))).toBe(false)
  })
})

describe('Semantic Scholar as a third source', () => {
  const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

  /** A record shaped like the S2 adapter's output. */
  const s2Record = (id: string, title: string) => ({
    id,
    source: 'semantic-scholar' as const,
    title,
    authors: '',
    published: '2026-07-01',
    abstract: 'tactile simulation',
    absUrl: 'u',
    pdfUrl: 'p',
    cite: undefined,
  })

  function serviceWith(
    storageDir: string,
    s2: { fetchCandidates: (query: { maxCandidates: number }) => Promise<unknown[]> } | null,
    arxivRecords: unknown[],
  ): { svc: RecommendService; quotas: number[] } {
    const quotas: number[] = []
    const svc = new RecommendService(gate, {
      completeText: async (options: { user: string }) => {
        const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
        return JSON.stringify(indices.map((i) => ({ i, score: 60, reason: 'r', summary: 's' })))
      },
    } as never, storageDir)
    const sources: Record<string, unknown> = {
      arxiv: { id: 'arxiv', label: 'arXiv', fetchCandidates: async () => arxivRecords },
    }
    if (s2 !== null) {
      sources['semantic-scholar'] = {
        id: 'semantic-scholar',
        label: 'Semantic Scholar',
        // A citation-aware index gets the FULL quota (only HF Daily is capped).
        fetchCandidates: async (query: { maxCandidates: number }) => {
          quotas.push(query.maxCandidates)
          return await s2.fetchCandidates(query)
        },
      }
    }
    ;(svc as unknown as { sources: Record<string, unknown> }).sources = sources
    return { svc, quotas }
  }

  const config = (over: Record<string, unknown> = {}) => ({
    query: 'tactile simulation',
    sources: ['arxiv', 'semantic-scholar'],
    categories: [],
    timeWindowDays: 0,
    showCount: 5,
    autoTranslate: false,
    phrases: ['tactile simulation'],
    ...over,
  })

  it('pools it with the others and merges papers by their arXiv id', async () => {
    const shared = {
      id: '2607.12345',
      source: 'arxiv' as const,
      title: 'Shared Paper',
      authors: '',
      published: '2026-07-01',
      abstract: 'tactile simulation',
      absUrl: 'u',
      pdfUrl: 'p',
    }
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-s2-'))
    const { svc, quotas } = serviceWith(storageDir, { fetchCandidates: async () => [shared, s2Record('2607.99999', 'S2 Only')] }, [shared])
    const result = await svc.recommend('/ws-s2', config(), { provider: 'p', model: 'm' })
    // One paper, seen twice, offered once.
    expect(result.pooled).toBe(2)
    expect(result.candidates.map((candidate) => candidate.id).sort()).toEqual(['2607.12345', '2607.99999'])
    // The index source got the whole pool quota.
    expect(quotas[0]).toBe(1000)
    await rm(storageDir, { recursive: true, force: true })
  })

  it('adds citation-graph neighbours when the run is anchored on a paper', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input))
      return new Response(JSON.stringify({
        data: [{
          paperId: 'p1',
          title: 'A Neighbour Paper',
          abstract: 'tactile simulation neighbour',
          year: 2026,
          authors: [{ name: 'A' }],
          externalIds: { ArXiv: '2607.55555' },
          url: 'u',
        }],
      }), { headers: { 'content-type': 'application/json' } })
    }))
    const arxivRecord = { id: '2607.11111', source: 'arxiv' as const, title: 'Seed Paper', authors: '', published: '2026-07-01', abstract: 'tactile simulation', absUrl: 'u', pdfUrl: 'p' }
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-s2-sim-'))
    const { svc } = serviceWith(storageDir, { fetchCandidates: async () => [] }, [arxivRecord])
    const result = await svc.recommend('/ws-similar', config({ similarTo: { id: '2607.11111', title: 'Seed Paper' } }), { provider: 'p', model: 'm' })
    expect(calls[0]).toContain('/recommendations')
    expect(result.candidates.map((candidate) => candidate.id)).toContain('2607.55555')
    await rm(storageDir, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  it('keeps the rest of the pool when the similar lookup fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })))
    const arxivRecord = { id: '2607.11111', source: 'arxiv' as const, title: 'Seed Paper', authors: '', published: '2026-07-01', abstract: 'tactile simulation', absUrl: 'u', pdfUrl: 'p' }
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-s2-fail-'))
    const { svc } = serviceWith(storageDir, { fetchCandidates: async () => [] }, [arxivRecord])
    const result = await svc.recommend('/ws-similar-fail', config({ similarTo: { id: '2607.11111', title: 'Seed Paper' } }), { provider: 'p', model: 'm' })
    // The arXiv paper still made it through…
    expect(result.candidates.map((candidate) => candidate.id)).toContain('2607.11111')
    // …and the failure is reported rather than hidden.
    expect(result.failedSources).toContain('Semantic Scholar')
    await rm(storageDir, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })
})

describe('tmp download integrity', () => {
  const gate = (async (cwd: string) => ({ ok: true, canonical: cwd })) as WorkspaceGate
  const pick = { id: '2608.29749v1', title: 'A Truncated Paper', pdfUrl: 'https://arxiv.org/pdf/2608.29749v1' }
  const service = (): RecommendService => new RecommendService(gate, { completeText: async () => '' } as never)

  /** Starts like a PDF but carries no cross-reference table or trailer. */
  const truncated = (): Uint8Array => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(6000, 0x41)])
  const complete = (): Uint8Array => Buffer.concat([truncated(), Buffer.from('\nstartxref\n1234\n%%EOF\n')])
  const targetOf = (ws: string): string => join(ws, 'library', 'tmp', paperFileName(pick.title, pick.id))

  it('refuses to save a body that never ends like a PDF', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(truncated(), { status: 200 })))
    const ws = await mkdtemp(join(tmpdir(), 'dsh-reader-trunc-'))
    const result = await service().downloadOne(ws, pick)
    expect(result.downloadedPath).toBeNull()
    expect(result.skippedReason).toContain('不完整')
    // Nothing was written — a broken file must not become "downloaded".
    await expect(readFile(targetOf(ws))).rejects.toThrow()
    await rm(ws, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  it('re-downloads a truncated file instead of trusting its name', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-reader-badfile-'))
    await mkdir(join(ws, 'library', 'tmp'), { recursive: true })
    // A leftover from the bad batch: exists on disk, unopenable by PDF.js.
    await writeFile(targetOf(ws), truncated())
    const fetchMock = vi.fn(async () => new Response(complete(), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await service().downloadOne(ws, pick)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.downloadedPath).not.toBeNull()
    expect(Buffer.from(await readFile(targetOf(ws))).toString()).toContain('%%EOF')
    await rm(ws, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  it('still skips a file that is genuinely complete', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-reader-goodfile-'))
    await mkdir(join(ws, 'library', 'tmp'), { recursive: true })
    await writeFile(targetOf(ws), complete())
    const fetchMock = vi.fn(async () => new Response(complete(), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await service().downloadOne(ws, pick)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.downloadedPath).not.toBeNull()
    expect(result.skippedReason).toBeNull()
    await rm(ws, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  /**
   * Resuming is what makes a 25 MB paper feasible on this machine's link: arXiv
   * serves through a SIN CDN edge at 20–75 KB/s (measured), so throwing away a
   * half-finished transfer costs minutes. The safety rule that makes it sound is
   * that a `Range` request is only trusted when the answer is 206 — a 200 means
   * the server ignored it and re-sent everything, which must NOT be appended.
   */
  it('resumes a staged .part with a Range request and appends the rest', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-reader-resume-'))
    await mkdir(join(ws, 'library', 'tmp'), { recursive: true })
    const full = complete()
    // Half the body already staged by an interrupted attempt.
    const half = Math.floor(full.byteLength / 2)
    await writeFile(`${targetOf(ws)}.part`, full.subarray(0, half))
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range
      expect(range).toBe(`bytes=${half}-`)
      return new Response(full.subarray(half), {
        status: 206,
        headers: {
          'content-length': String(full.byteLength - half),
          'content-range': `bytes ${half}-${full.byteLength - 1}/${full.byteLength}`,
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await service().downloadOne(ws, pick)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.downloadedPath).not.toBeNull()
    // The stitched file is byte-identical to a fresh download.
    expect(Buffer.from(await readFile(targetOf(ws)))).toEqual(Buffer.from(full))
    // The sidecar is gone once the real name exists.
    await expect(readFile(`${targetOf(ws)}.part`)).rejects.toThrow()
    await rm(ws, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  it('starts over when the server ignores Range and answers 200', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-reader-norange-'))
    await mkdir(join(ws, 'library', 'tmp'), { recursive: true })
    const full = complete()
    const half = Math.floor(full.byteLength / 2)
    await writeFile(`${targetOf(ws)}.part`, full.subarray(0, half))
    // No `accept-ranges` → the host still sends Range but must not append a 200.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(full, { status: 200 })))
    const result = await service().downloadOne(ws, pick)
    expect(result.downloadedPath).not.toBeNull()
    // Not half + full: the stale prefix was discarded, so the file is exact.
    expect(Buffer.from(await readFile(targetOf(ws)))).toEqual(Buffer.from(full))
    await rm(ws, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  it('keeps the staged bytes when the transfer is cut short', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-reader-partial-'))
    await mkdir(join(ws, 'library', 'tmp'), { recursive: true })
    const full = complete()
    // Declares the full length but delivers less: the classic truncated body.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(full.subarray(0, full.byteLength - 20), {
      status: 200,
      headers: { 'content-length': String(full.byteLength) },
    })))
    const result = await service().downloadOne(ws, pick)
    expect(result.downloadedPath).toBeNull()
    expect(result.skippedReason).toContain('不完整')
    // A broken file must never own the real name…
    await expect(readFile(targetOf(ws))).rejects.toThrow()
    // …but the bytes already paid for are staged for the next attempt.
    const staged = await readFile(`${targetOf(ws)}.part`)
    expect(staged.byteLength).toBe(full.byteLength - 20)
    await rm(ws, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })
})

describe('download timeout sizing', () => {
  /**
   * The old flat 90 s encoded a bandwidth assumption: it only completes a 25 MB
   * paper when the link holds 285 KB/s, while this machine measures 20–75 KB/s
   * to arXiv's SIN edge. The deadline must therefore scale with the body and
   * only guard the "unknown size" case with the ceiling.
   */
  it('scales with the declared body size at a pessimistic rate', () => {
    // 25 MB is this repo's real worst case (2210.02747): ~17 min at 24 KB/s.
    expect(downloadTimeoutMs(25_147_129)).toBe(1_023_239)
    // 10 MB at 24 KB/s ≈ 7 min — well past the old flat 90 s.
    expect(downloadTimeoutMs(10 * 1024 * 1024)).toBeGreaterThan(7 * 60_000)
    expect(downloadTimeoutMs(10 * 1024 * 1024)).toBeLessThan(40 * 60_000)
  })

  it('floors tiny bodies and ceilings unknown sizes', () => {
    // A 100 KB paper must not get an absurdly tight deadline.
    expect(downloadTimeoutMs(100 * 1024)).toBe(60_000)
    expect(downloadTimeoutMs(0)).toBe(40 * 60_000)
    expect(downloadTimeoutMs(Number.NaN)).toBe(40 * 60_000)
  })
})

describe('looksLikeCompletePdf', () => {
  it('accepts a body that carries the trailer', () => {
    const body = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2048, 0x20), Buffer.from('%%EOF\n')])
    expect(looksLikeCompletePdf(body)).toBe(true)
  })

  it('rejects a body truncated before the trailer', () => {
    // Exactly the shape of the three papers that failed with "Invalid PDF structure".
    const body = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(6000, 0x41)])
    expect(looksLikeCompletePdf(body)).toBe(false)
  })

  it('rejects payloads too small to be a document', () => {
    expect(looksLikeCompletePdf(Buffer.from('%PDF-1.7'))).toBe(false)
    expect(looksLikeCompletePdf(new Uint8Array(0))).toBe(false)
  })
})
