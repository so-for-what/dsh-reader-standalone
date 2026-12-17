/**
 * “Cited-by” service: for one library PDF, list the articles that cite it.
 *
 * Two layers, mirroring the reader's “in-library first, open web optional”
 * principle:
 *   1. library  — free, offline: the citing papers are the reverse edges of
 *      the in-library citation graph (a citing paper's references contains
 *      the target's title, so everything needed is already on disk). Reuses
 *      CitationService.build (which also feeds the citation-graph panel).
 *   2. online   — optional, networked: OpenAlex (free, no API key) locates the
 *      work by title (confidence-checked) and returns the open-web citing
 *      works, so the reader can look past what is already in the library.
 *
 * The fetch implementation is injectable for tests, like the recommend
 * sources' `fetchImpl` pattern. All URL construction / JSON parsing stays in
 * core/citations.ts (pure, unit-tested) — this service only does the gated
 * graph reuse + the two HTTP calls.
 * @module dsh-reader/host/cited-by
 */

import type { ReaderEnvelope, ReaderErrorCode } from '../core/types.ts'
import {
  citedByFromGraph,
  matchOpenAlexWork,
  openAlexCitedByUrl,
  openAlexWorkSearchUrl,
  parseOpenAlexCitedBy,
  type CitedByLibraryItem,
  type CitedByOnlineItem,
} from '../core/citations.ts'
import type { CitationService } from './citations.ts'
import type { WorkspaceGate } from './gate.ts'

const fail = (code: ReaderErrorCode, message: string): ReaderEnvelope<never> => ({ ok: false, error: { code, message } })
const ok = <T,>(value: T): ReaderEnvelope<T> => ({ ok: true, value })

/** How long an OpenAlex call may take before we give up. */
const OPENALEX_TIMEOUT_MS = 12_000

/** Result of the online query. */
export interface CitedByOnlineResult {
  /** The located OpenAlex work, when the title matched with confidence. */
  located: CitedByOnlineItem | null
  /** The open-web citing works (empty when nothing located / no citations). */
  items: CitedByOnlineItem[]
}

/**
 * Workspace-gated cited-by service: in-library reverse citations (free) plus
 * an optional OpenAlex lookup for the open web.
 */
export class CitedByService {
  constructor(
    private readonly gate: WorkspaceGate,
    private readonly citations: CitationService,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Who in the library cites the given PDF (free; reuse of the citation graph). */
  async library(cwd: string, rel: string): Promise<ReaderEnvelope<{ items: CitedByLibraryItem[] }>> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return fail(verdict.error.code, verdict.error.message)
    const graph = await this.citations.build(cwd)
    if (!graph.ok) return fail(graph.error.code, graph.error.message)
    return ok({ items: citedByFromGraph(graph.value, rel) })
  }

  /** Who cites the title on the open web (OpenAlex; network call). */
  async online(cwd: string, title: string): Promise<ReaderEnvelope<CitedByOnlineResult>> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return fail(verdict.error.code, verdict.error.message)
    const query = title.trim()
    if (query === '') return fail('internal', 'empty title')

    const searchUrl = openAlexWorkSearchUrl(query)
    let located: CitedByOnlineItem | null = null
    try {
      const searchResponse = await this.fetchImpl(searchUrl, { signal: AbortSignal.timeout(OPENALEX_TIMEOUT_MS) })
      if (!searchResponse.ok) return fail('internal', `openalex search ${searchResponse.status}`)
      located = matchOpenAlexWork(await searchResponse.json(), query)
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : String(error))
    }
    if (located === null || located.openalexId === '') return ok({ located: null, items: [] })

    try {
      const citedResponse = await this.fetchImpl(openAlexCitedByUrl(located.openalexId), { signal: AbortSignal.timeout(OPENALEX_TIMEOUT_MS) })
      if (!citedResponse.ok) return fail('internal', `openalex cited-by ${citedResponse.status}`)
      return ok({ located, items: parseOpenAlexCitedBy(await citedResponse.json()) })
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : String(error))
    }
  }
}
