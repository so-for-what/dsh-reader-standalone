/**
 * Browser client for the host /dsh-reader routes: typed JSON envelope calls
 * plus the raw PDF byte URL. Same-origin relative fetch (the page and the
 * routes share the webserver).
 * @module dsh-reader/client/api
 */

import type { AnnotationKind, AskMode, AutoOutlineRow, DownloadAfter, LibraryListing, LibrarySearchResult, ModelOption, OcrTask, PdfAnnotationView, ReaderProgress, ReaderReadStatus, RecommenderCandidate, RecommendConfig, RecommendPick, RecommendPickResult, RecommendRoundResult, ReaderEnvelope, ReaderError, ReaderScope, ReaderTemplateKey, ReviewSyncReport } from '../core/types.ts'
import type { ReferenceEntry, ReferenceList } from '../core/references.ts'
import type { KbCollection } from '../core/knowledge.ts'
import type { GlossaryEntry } from '../core/glossary.ts'
import type { CiteGraph, CitedByLibraryItem, CitedByOnlineItem } from '../core/citations.ts'
import type { ReadtimeRecord } from '../core/readtime.ts'
import type { ResearchMapFile, ResearchQuestion, ResearchStance } from '../core/research-map.ts'
import type { TaggingJob } from '../core/research-tagging.ts'
import type { PaperSuggestion, SuggestionMemory } from '../core/research-suggest.ts'
import type { ChatThread } from '../core/chat-history.ts'
import type { RecommendJobEvent, RecommendJobSummary } from '../core/recommend-jobs.ts'
import type { LookupClues } from '../core/lookup.ts'
import type { AskJobEvent, AskJobOwner, AskJobRequest, AskJobSummary } from '../core/ask-jobs.ts'
import type { SeedPaper } from '../core/seeds.ts'
import type { RebuildStartResult, RebuildStatus } from '../core/rebuild.ts'

/** Transport failure (fetch threw or the response was not JSON). */
const TRANSPORT_ERROR: ReaderError = { code: 'internal', message: 'reader route unavailable' }

/** Decode a JSON envelope response; never throws. */
async function decodeEnvelope<T>(response: Response): Promise<ReaderEnvelope<T>> {
  try {
    const envelope = await response.json() as unknown
    if (typeof envelope !== 'object' || envelope === null) return { ok: false, error: TRANSPORT_ERROR }
    const record = envelope as Record<string, unknown>
    if (record.ok === true) return { ok: true, value: record.value as T }
    return { ok: false, error: (record.error as ReaderError | undefined) ?? TRANSPORT_ERROR }
  } catch {
    return { ok: false, error: TRANSPORT_ERROR }
  }
}

/** The raw PDF byte URL for one library file (no byte fetching here). */
export function fileUrl(cwd: string, path: string): string {
  return `/dsh-reader/file?${new URLSearchParams({ cwd, path }).toString()}`
}

/** One AI stream event from the /dsh-reader/ask SSE route. */
export type AskEvent =
  | { kind: 'delta'; text: string }
  | { kind: 'note'; note: AskStreamNote }
  | { kind: 'done' }
  | { kind: 'error'; message: string }

/**
 * A progress note the host raises while it is still working — a transient
 * upstream failure it is retrying, or an empty completion it is re-asking.
 * Mirrors the host's `AskNote`; the client owns the wording.
 */
export interface AskStreamNote {
  kind: 'retry' | 'empty'
  attempt: number
  total: number
  reason: string
}

/** Parse one SSE frame (the host writes `event:<name>` + `data:<json>`). */
function parseSseFrame(frame: string): AskEvent | null {
  let event = ''
  let data = ''
  for (const line of frame.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('event:')) event = trimmed.slice(6).trim()
    else if (trimmed.startsWith('data:')) data += trimmed.slice(5).trim()
  }
  let parsed: unknown = null
  try {
    parsed = JSON.parse(data) as unknown
  } catch {
    parsed = null
  }
  const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
  if (event === 'delta') return { kind: 'delta', text: typeof record.text === 'string' ? record.text : '' }
  if (event === 'note') {
    const round = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    return {
      kind: 'note',
      note: {
        kind: record.kind === 'empty' ? 'empty' : 'retry',
        attempt: round(record.attempt),
        total: round(record.total),
        reason: typeof record.reason === 'string' ? record.reason : '',
      },
    }
  }
  if (event === 'done') return { kind: 'done' }
  if (event === 'error') return { kind: 'error', message: typeof record.message === 'string' ? record.message : 'ask failed' }
  return null
}

/** One event of a whole-library content search stream. */
export type SearchEvent =
  | { kind: 'progress'; stage: 'scan' | 'extract' | 'ai'; done: number; total: number; message: string }
  | { kind: 'result'; result: LibrarySearchResult }
  | { kind: 'done' }
  | { kind: 'error'; message: string }

/** Parse one search SSE frame (progress / result / done / error). */
function parseSearchFrame(frame: string): SearchEvent | null {
  let event = ''
  let data = ''
  for (const line of frame.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('event:')) event = trimmed.slice(6).trim()
    else if (trimmed.startsWith('data:')) data += trimmed.slice(5).trim()
  }
  if (event === 'done') return { kind: 'done' }
  if (event === 'error') {
    let message = 'search failed'
    try {
      const parsed = JSON.parse(data) as { message?: unknown }
      if (typeof parsed.message === 'string') message = parsed.message
    } catch { /* keep fallback */ }
    return { kind: 'error', message }
  }
  let parsed: unknown = null
  try {
    parsed = JSON.parse(data) as unknown
  } catch {
    return null
  }
  const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
  if (event === 'progress') {
    const stage = record.stage === 'scan' || record.stage === 'extract' || record.stage === 'ai' ? record.stage : null
    if (stage === null) return null
    return {
      kind: 'progress',
      stage,
      done: typeof record.done === 'number' ? record.done : 0,
      total: typeof record.total === 'number' ? record.total : 0,
      message: typeof record.message === 'string' ? record.message : '',
    }
  }
  if (event === 'result') return { kind: 'result', result: record as unknown as LibrarySearchResult }
  return null
}

/** POST one search request and yield its SSE events. */
async function* searchSse(payload: Record<string, unknown>, signal?: AbortSignal): AsyncIterable<SearchEvent> {
  let response: Response
  try {
    response = await fetch('/dsh-reader/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (caught) {
    if (signal !== undefined && signal.aborted) {
      yield { kind: 'done' }
      return
    }
    yield { kind: 'error', message: TRANSPORT_ERROR.message }
    return
  }
  if (!response.ok || response.body === null) {
    yield { kind: 'error', message: `search failed: ${response.status}` }
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const event = parseSearchFrame(frame)
        if (event !== null) yield event
      }
    }
  } catch (caught) {
    if (signal !== undefined && signal.aborted) {
      yield { kind: 'done' }
      return
    }
    throw caught
  } finally {
    reader.releaseLock()
  }
}

/** POST a JSON payload to one SSE route and yield its parsed events. */
async function* postSse(path: string, payload: Record<string, unknown>, signal?: AbortSignal): AsyncIterable<AskEvent> {
  let response: Response
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (caught) {
    if (signal !== undefined && signal.aborted) {
      yield { kind: 'done' }
      return
    }
    yield { kind: 'error', message: TRANSPORT_ERROR.message }
    return
  }
  if (!response.ok || response.body === null) {
    yield { kind: 'error', message: `request failed: ${response.status}` }
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const event = parseSseFrame(frame)
        if (event !== null) yield event
      }
    }
  } catch (caught) {
    if (signal !== undefined && signal.aborted) {
      yield { kind: 'done' }
      return
    }
    throw caught
  } finally {
    reader.releaseLock()
  }
}

/** Typed reader operations over the wire. */
export class ReaderApi {
  /** List one library directory (rel path; '' = library root). */
  async list(cwd: string, path = ''): Promise<ReaderEnvelope<LibraryListing>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/list?${new URLSearchParams({ cwd, path }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<LibraryListing>(response)
  }

  /** Fetch a PDF's bytes (rejects on HTTP error; caller handles). */
  async fetchPdf(cwd: string, path: string): Promise<ArrayBuffer> {
    const response = await fetch(fileUrl(cwd, path))
    if (!response.ok) throw new Error(`pdf fetch failed: ${response.status}`)
    return response.arrayBuffer()
  }

  /**
   * Does one library-relative path still exist?
   *
   * `candidate.inLibrary` is a snapshot taken when the paper was *located* and
   * it is persisted with the result, so a file the reader later deleted (or
   * moved to the trash) keeps advertising “already in the library” and hides
   * the download button for a paper that is no longer there. Ask the host,
   * which stats the file, and only trust the marker when this says yes.
   */
  async fileExists(cwd: string, path: string): Promise<boolean> {
    try {
      // The route only serves GET, so ask with GET and drop the body: the
      // envelope is decided by the status code alone.
      const response = await fetch(`/dsh-reader/file?${new URLSearchParams({ cwd, path }).toString()}`)
      void response.body?.cancel().catch(() => undefined)
      return response.ok
    } catch {
      // A transport failure must not turn a real copy into “missing”: that
      // would offer a duplicate download for a file the library has.
      return true
    }
  }

  /** Fetch a markdown file's text (rejects on HTTP error; caller handles). */
  async fetchText(cwd: string, path: string): Promise<string> {
    const response = await fetch(fileUrl(cwd, path))
    if (!response.ok) throw new Error(`text fetch failed: ${response.status}`)
    return response.text()
  }

  /** List the in-place PDF annotations. */
  async listAnnotations(cwd: string, pdf: string): Promise<ReaderEnvelope<PdfAnnotationView[]>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/annotations?${new URLSearchParams({ cwd, pdf }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<PdfAnnotationView[]>(response)
  }

  /** Write one annotation directly into the PDF. */
  async addAnnotation(cwd: string, pdf: string, input: { page: number; kind: AnnotationKind; id: string; rect: number[]; quadpoints?: number[]; comment?: string; quote?: string; color?: string }): Promise<ReaderEnvelope<{ id: string; savedAt: number }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/annotate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, pdf, ...input }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ id: string; savedAt: number }>(response)
  }

  /** Remove one annotation from the PDF. */
  async removeAnnotation(cwd: string, pdf: string, id: string): Promise<ReaderEnvelope<{ removed: boolean; savedAt: number }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/unannotate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, pdf, id }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ removed: boolean; savedAt: number }>(response)
  }

  /** Update one annotation's /Contents text. */
  async updateAnnotation(cwd: string, pdf: string, id: string, contents: string): Promise<ReaderEnvelope<{ updated: boolean; savedAt: number }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, pdf, id, contents }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ updated: boolean; savedAt: number }>(response)
  }

  /** List selectable provider/model pairs for the AI sidebar. */
  async listModels(): Promise<ModelOption[]> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/models')
    } catch {
      return []
    }
    const envelope = await decodeEnvelope<ModelOption[]>(response)
    return envelope.ok ? envelope.value : []
  }

  /** Stream one AI ask (translate/elaborate/question/template) as SSE events. */
  async *ask(payload: { provider: string; model: string; mode: AskMode; text: string; targetLang?: 'zh' | 'en'; question?: string; scope?: ReaderScope; template?: ReaderTemplateKey; reasoningEffort?: string; history?: Array<{ role: 'user' | 'assistant'; content: string }> }, signal?: AbortSignal): AsyncIterable<AskEvent> {
    yield * postSse('/dsh-reader/ask', payload as unknown as Record<string, unknown>, signal)
  }

  /** Stream a whole-notes summary into `<pdf>.summary.md`. */
  async *summarize(payload: { cwd: string; pdf: string; provider: string; model: string; reasoningEffort?: string }, signal?: AbortSignal): AsyncIterable<AskEvent> {
    yield * postSse('/dsh-reader/summarize', payload as unknown as Record<string, unknown>, signal)
  }

  /** Extract a continuous page range's plain text via the host (pdf.js). */
  async extractText(cwd: string, pdf: string, from: number, to: number): Promise<ReaderEnvelope<{ totalPages: number; text: string }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/text?${new URLSearchParams({ cwd, pdf, from: String(from), to: String(to) }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ totalPages: number; text: string }>(response)
  }

  /** Recognize one captured PDF region via the host's vision model. */
  async recognize(imageDataUrl: string, task: OcrTask, model?: string): Promise<ReaderEnvelope<{ text: string; model: string; markdown?: string; csv?: string; rowCount?: number }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/ocr', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ image: imageDataUrl, task, model }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ text: string; model: string; markdown?: string; csv?: string; rowCount?: number }>(response)
  }

  /** Stream one whole-library content search (SSE: progress → result). */
  async *searchLibrary(payload: { cwd: string; query: string; useAi: boolean; provider: string; model: string }, signal?: AbortSignal): AsyncIterable<SearchEvent> {
    yield * searchSse(payload as unknown as Record<string, unknown>, signal)
  }

  /** Stream one “find & download papers into tmp/” round (SSE: progress → result). */
  async *recommend(payload: { cwd: string; config: RecommendConfig; provider: string; model: string; reasoningEffort?: string }, signal?: AbortSignal): AsyncIterable<RecommendEvent> {
    yield * recommendSse(payload as unknown as Record<string, unknown>, signal)
  }

  /**
   * Launch a search as a BACKGROUND job and return at once.
   *
   * Preferred over `recommend()`: the run belongs to the host, so closing the
   * panel (or reloading the page) no longer stops it. Follow it with
   * `streamRecommendJob`, and re-attach later with `listRecommendJobs`.
   */
  async startRecommendJob(payload: {
    cwd: string
    /** The panel session that owns the run (lets a re-opened panel re-attach). */
    sessionId: string
    config: RecommendConfig
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<ReaderEnvelope<{ job: RecommendJobSummary }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ job: RecommendJobSummary }>(response)
  }

  /**
   * Launch a download batch as a BACKGROUND job and return at once.
   *
   * Preferred over `downloadPicks()` for the same reason `startRecommendJob` is
   * preferred over `recommend()`: the files keep landing with the panel closed,
   * and several batches (or single papers) may be in flight at the same time.
   */
  async startRecommendDownload(payload: {
    cwd: string
    sessionId: string
    papers: readonly RecommendPick[]
    /** Optional post-download conveniences (to-read flag, move to 正式/). */
    after?: DownloadAfter
  }): Promise<ReaderEnvelope<{ job: RecommendJobSummary }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend/download/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ job: RecommendJobSummary }>(response)
  }

  /**
   * Subscribe to one background job from sequence `from` (0 = full replay).
   * Aborting the signal only detaches this subscriber — the run keeps going.
   */
  async *streamRecommendJob(jobId: string, from: number, signal?: AbortSignal): AsyncIterable<RecommendJobEvent> {
    yield * recommendJobSse(jobId, from, signal)
  }

  /** The workspace's background runs, newest first. */
  async listRecommendJobs(cwd: string): Promise<ReaderEnvelope<{ jobs: RecommendJobSummary[] }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ jobs: RecommendJobSummary[] }>(response)
  }

  /**
   * The papers this workspace has READ, as candidate search seeds.
   *
   * Titles come from the file names (paper-inbox convention), so the caller
   * treats them as fuzzy hints, not as citable metadata.
   */
  async listRecommendSeeds(cwd: string): Promise<ReaderEnvelope<{ seeds: SeedPaper[] }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend/seeds', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ seeds: SeedPaper[] }>(response)
  }

  /** Stop a background run (no-op when it already finished). */
  async stopRecommendJob(jobId: string): Promise<ReaderEnvelope<{ stopped: boolean }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend/stop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ stopped: boolean }>(response)
  }

  /** Clear the per-workspace recommend recall (previously seen papers return). */
  async resetRecall(cwd: string): Promise<ReaderEnvelope<{ reset: boolean }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, reset: true }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ reset: boolean }>(response)
  }

  /** Download exactly the picked papers into library/tmp/. */
  async downloadPicks(cwd: string, picks: RecommendPick[]): Promise<ReaderEnvelope<{ items: RecommendPickResult[] }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend/download', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, papers: picks }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ items: RecommendPickResult[] }>(response)
  }

  /**
   * Look a paper up by clue(s): title / arXiv id / DOI / author.
   *
   * Unlike `locatePaper` this is not anchored on a single verbatim title — it
   * queries arXiv + Semantic Scholar + OpenAlex and ranks what comes back
   * against the parsed clues. No model call is made, so it costs nothing.
   */
  async lookupPaper(
    cwd: string,
    request: { raw: string; title?: string; authors?: string[]; year?: string; arxivId?: string; doi?: string },
  ): Promise<ReaderEnvelope<{ clues: LookupClues; candidates: RecommenderCandidate[]; usedSources: string[]; failedSources: string[]; fetched: number; emptyReason?: 'cjk-only' }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, ...request }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ clues: LookupClues; candidates: RecommenderCandidate[]; usedSources: string[]; failedSources: string[]; fetched: number }>(response)
  }

  /** Precise-mode step 1: locate the exact referenced paper (no LLM, cheap). */
  async locatePaper(cwd: string, title: string): Promise<ReaderEnvelope<{ paper: RecommenderCandidate | null }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend/locate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, title }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ paper: RecommenderCandidate | null }>(response)
  }

  /** Precise-mode step 2: analyze the located paper along template dimensions. */
  async analyzePaper(
    target: { title: string; abstract: string; published?: string },
    opts: { provider: string; model: string; template?: string; signal?: AbortSignal; reasoningEffort?: string },
  ): Promise<ReaderEnvelope<{ text: string; template?: string }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/recommend/analyze', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target, provider: opts.provider, model: opts.model, template: opts.template, reasoningEffort: opts.reasoningEffort }),
        signal: opts.signal,
      })
    } catch (caught) {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ text: string; template?: string }>(response)
  }

  /** Institutional half-auto download, step 1: open in browser + stage. */
  async instPrepare(cwd: string, target: { title: string; doi?: string; url?: string }): Promise<ReaderEnvelope<{
    openedUrl: string
    stagingDir: string
    openedAt: number
    instruction: string
  }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/institutional/prepare', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, target }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ openedUrl: string; stagingDir: string; openedAt: number; instruction: string }>(response)
  }

  /** Institutional half-auto download, step 2: collect + rename into tmp/. */
  async instCollect(cwd: string, target: { title: string; source?: string; since?: number }): Promise<ReaderEnvelope<{
    downloadedPath: string
    name: string
  }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/institutional/collect', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, target }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ downloadedPath: string; name: string }>(response)
  }

  /** Auto-extract a document outline (host heuristic) when the PDF has none. */
  async autoOutline(cwd: string, pdf: string): Promise<ReaderEnvelope<{ rows: AutoOutlineRow[] }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/outline-auto?${new URLSearchParams({ cwd, pdf }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ rows: AutoOutlineRow[] }>(response)
  }

  /** Extract the reference list of a library PDF (host-side text parsing). */
  async references(cwd: string, pdf: string): Promise<ReaderEnvelope<ReferenceList>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/references?${new URLSearchParams({ cwd, pdf }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<ReferenceList>(response)
  }

  /** Download one reference's PDF into library/tmp/ (when it has an arXiv id). */
  async downloadReference(cwd: string, entry: ReferenceEntry): Promise<ReaderEnvelope<{ index: number; downloadedPath: string | null; skippedReason: string | null }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/references/download', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, entry }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ index: number; downloadedPath: string | null; skippedReason: string | null }>(response)
  }

  /** Collect every article + its notes for the knowledge-base view. */
  async kbCollect(cwd: string): Promise<ReaderEnvelope<KbCollection>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/kb?${new URLSearchParams({ cwd }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<KbCollection>(response)
  }

  /** Assemble + write the knowledge-base markdown into library/知识库/. */
  async kbGenerate(cwd: string): Promise<ReaderEnvelope<{ file: string; savedAt: number; articles: number }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/kb/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ file: string; savedAt: number; articles: number }>(response)
  }

  /** Stream an answer restricted to the read papers' notes (KB ask mode). */
  async *kbAsk(payload: { cwd: string; provider: string; model: string; question: string }, signal?: AbortSignal): AsyncIterable<AskEvent> {
    yield * postSse('/dsh-reader/kb/ask', payload as unknown as Record<string, unknown>, signal)
  }

  /** List every glossary entry of one workspace. */
  async glossaryList(cwd: string): Promise<ReaderEnvelope<GlossaryEntry[]>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/glossary?${new URLSearchParams({ cwd }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<GlossaryEntry[]>(response)
  }

  /** Insert or update one glossary term. */
  async glossaryUpsert(cwd: string, term: string, definition: string, aliases: string[] = []): Promise<ReaderEnvelope<GlossaryEntry>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/glossary', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, term, definition, aliases }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<GlossaryEntry>(response)
  }

  /** Remove one glossary term. */
  async glossaryRemove(cwd: string, term: string): Promise<ReaderEnvelope<{ removed: boolean }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/glossary/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, term }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ removed: boolean }>(response)
  }

  /** Build the library-wide citation graph (host: PDF reference text). */
  async citations(cwd: string): Promise<ReaderEnvelope<CiteGraph>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/citations?${new URLSearchParams({ cwd }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<CiteGraph>(response)
  }

  /** In-library reverse citations: who cites the given PDF (free, offline). */
  async citedByLibrary(cwd: string, pdf: string): Promise<ReaderEnvelope<{ items: CitedByLibraryItem[] }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/cited-by?${new URLSearchParams({ cwd, pdf }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ items: CitedByLibraryItem[] }>(response)
  }

  /** Open-web reverse citations via OpenAlex: locate by title, list citing works. */
  async citedByOnline(cwd: string, title: string): Promise<ReaderEnvelope<{ located: CitedByOnlineItem | null; items: CitedByOnlineItem[] }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/cited-by/online?${new URLSearchParams({ cwd, title }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ located: CitedByOnlineItem | null; items: CitedByOnlineItem[] }>(response)
  }

  /**
   * List the stored ask threads of one document, most recently updated first —
   * a document may own several (see the session picker in the AI sidebar).
   */
  async chatList(cwd: string, selected?: string): Promise<ReaderEnvelope<{ threads: ChatThread[] }>> {
    let response: Response
    try {
      const params: Record<string, string> = selected === undefined || selected === ''
        ? { cwd }
        : { cwd, pdf: selected }
      response = await fetch(`/dsh-reader/chats?${new URLSearchParams(params).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ threads: ChatThread[] }>(response)
  }

  /** Read exactly one stored ask thread by id. */
  async chatGet(cwd: string, id: string): Promise<ReaderEnvelope<{ thread: ChatThread | null }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/chats?${new URLSearchParams({ cwd, id }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ thread: ChatThread | null }>(response)
  }

  /** Persist one ask thread (upsert by its own id). */
  async chatSave(cwd: string, thread: ChatThread): Promise<ReaderEnvelope<{ thread: ChatThread | null }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/chats', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, ...thread }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ thread: ChatThread | null }>(response)
  }

  /** Rename one stored ask thread. */
  async chatRename(cwd: string, id: string, title: string): Promise<ReaderEnvelope<{ thread: ChatThread | null }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/chats/rename', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, id, title }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ thread: ChatThread | null }>(response)
  }

  /**
   * Drop stored ask threads: one by `id`, or every thread of a document when
   * only `selected` is given.
   */
  async chatRemove(cwd: string, target: { id?: string; selected?: string }): Promise<ReaderEnvelope<{ removed: number }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/chats/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, ...target }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ removed: number }>(response)
  }

  /** Read all per-workspace reading progress records. */
  async listProgress(cwd: string): Promise<ReaderEnvelope<Record<string, ReaderProgress>>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/progress?${new URLSearchParams({ cwd }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<Record<string, ReaderProgress>>(response)
  }

  /** Update one file's reading progress (any subset of status / star / page). */
  async setProgress(cwd: string, rel: string, patch: { status?: ReaderReadStatus; starred?: boolean; page?: number; backlog?: boolean }): Promise<ReaderEnvelope<ReaderProgress>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/progress', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, rel, ...patch }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<ReaderProgress>(response)
  }

  /** Read every per-workspace reading-time record. */
  async readtimeList(cwd: string): Promise<ReaderEnvelope<{ records: Record<string, ReadtimeRecord> }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/readtime?${new URLSearchParams({ cwd }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ records: Record<string, ReadtimeRecord> }>(response)
  }

  /** Append active-reading ms to one file's calendar-day bucket. */
  async addReadtime(cwd: string, rel: string, date: string, ms: number): Promise<ReaderEnvelope<ReadtimeRecord>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/readtime', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, rel, date, ms }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<ReadtimeRecord>(response)
  }

  /**
   * Reconcile one directory's review index (正式/评价.md, tmp/待读清单.md).
   *
   * Adds an entry for every article that has none and drops the entries whose
   * article is gone.
   */
  async reviewSync(cwd: string, dir: string): Promise<ReaderEnvelope<ReviewSyncReport>> {
    return this.postEnvelope<ReviewSyncReport>('/dsh-reader/review/sync', { cwd, dir })
  }

  /** Current build-alignment status (staleness of lib/ and web/ against src/). */
  async rebuildStatus(): Promise<ReaderEnvelope<RebuildStatus>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/rebuild')
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<RebuildStatus>(response)
  }

  /** Start a rebuild of whichever side is behind; returns at once. */
  async rebuildStart(): Promise<ReaderEnvelope<RebuildStartResult>> {
    return this.postEnvelope<RebuildStartResult>('/dsh-reader/rebuild', {})
  }


  // ─── background AI generation (ask jobs) ──────────────────────────────────

  /**
   * Launch a generation as a BACKGROUND job and return at once.
   *
   * Preferred over `ask()`: the run belongs to the host, so closing the panel
   * (or reloading the page) no longer aborts it. Follow it with
   * `streamAskJob`, and re-attach later with `listAskJobs`.
   */
  async startAskJob(payload: {
    cwd: string
    pdf: string
    /** The slot the run owns: one ask thread, or one single-shot mode. */
    owner: AskJobOwner
    request: AskJobRequest
  }): Promise<ReaderEnvelope<{ job: AskJobSummary }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/ask/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ job: AskJobSummary }>(response)
  }

  /**
   * Launch the whole-notes summarize as a BACKGROUND job.
   *
   * Its own entry point because the host builds the request from the PDF's
   * annotations (the client never sees that text), and the summary file is
   * written by the host when the run settles.
   */
  async startSummarizeJob(payload: {
    cwd: string
    pdf: string
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<ReaderEnvelope<{ job: AskJobSummary }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/summarize/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ job: AskJobSummary }>(response)
  }

  /**
   * Watch one background run (SSE). The first frame carries the output so far,
   * so attaching late never loses text. Aborting the signal only detaches this
   * subscriber — the run keeps going.
   */
  async *streamAskJob(jobId: string, signal?: AbortSignal): AsyncIterable<AskJobEvent> {
    yield * askJobSse(jobId, signal)
  }

  /** This workspace's runs, newest first (what a re-opened panel resumes from). */
  async listAskJobs(cwd: string): Promise<ReaderEnvelope<{ jobs: AskJobSummary[] }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/ask/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ jobs: AskJobSummary[] }>(response)
  }

  /** Stop a background run (no-op when it already finished). */
  async stopAskJob(jobId: string): Promise<ReaderEnvelope<{ stopped: boolean }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/ask/stop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ stopped: boolean }>(response)
  }

  /** Move a file/directory into another library directory. */
  async move(cwd: string, src: string, dst: string): Promise<ReaderEnvelope<{ path: string }>> {
    return this.postEnvelope('/dsh-reader/move', { cwd, src, dst })
  }

  /** Copy a file/directory into another library directory. */
  async copy(cwd: string, src: string, dst: string): Promise<ReaderEnvelope<{ path: string }>> {
    return this.postEnvelope('/dsh-reader/copy', { cwd, src, dst })
  }

  /** Promote a staging-area (tmp/) item into its own 正式/ article folder. */
  async promote(cwd: string, rel: string): Promise<ReaderEnvelope<{ path: string }>> {
    return this.postEnvelope('/dsh-reader/promote', { cwd, rel })
  }

  /** Move a file/directory into the library recycle bin (soft delete). */
  async remove(cwd: string, rel: string): Promise<ReaderEnvelope<{ path: string }>> {
    return this.postEnvelope('/dsh-reader/remove', { cwd, rel })
  }

  /** Permanently delete a trashed file/directory (trash-only). */
  async expunge(cwd: string, rel: string): Promise<ReaderEnvelope<{ path: string }>> {
    return this.postEnvelope('/dsh-reader/expunge', { cwd, rel })
  }

  /** Write markdown text into a library .md file. */
  async writeMarkdown(cwd: string, rel: string, content: string): Promise<ReaderEnvelope<{ path: string }>> {
    return this.postEnvelope('/dsh-reader/write', { cwd, rel, content })
  }

  /** Export the current PDF's annotations to `<pdf>.annotations.md`. */
  async exportAnnotations(cwd: string, pdf: string): Promise<ReaderEnvelope<{ file: string; savedAt: number }>> {
    let response: Response
    try {
      response = await fetch('/dsh-reader/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd, pdf }),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    const result = await decodeEnvelope<{ file: string; savedAt: number }>(response)
    return result
  }

  /** POST a JSON body and decode the envelope (never throws). */
  /** POST one JSON payload and decode the standard envelope (default `{path}`). */
  private async postEnvelope<T = { path: string }>(path: string, payload: Record<string, unknown>): Promise<ReaderEnvelope<T>> {
    let response: Response
    try {
      response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<T>(response)
  }

  /** Load the workspace's research map (three-level 领域追溯 layer). */
  async researchMapGet(cwd: string): Promise<ReaderEnvelope<{ map: ResearchMapFile }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/research-map?${new URLSearchParams({ cwd }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ map: ResearchMapFile }>(response)
  }

  /** Replace the whole map (question edits, merges, anchor label changes). */
  async researchMapReplace(cwd: string, map: ResearchMapFile): Promise<ReaderEnvelope<{ map: ResearchMapFile }>> {
    return this.postEnvelope<{ map: ResearchMapFile }>('/dsh-reader/research-map', { cwd, map })
  }

  /** Add (or find by exact text) a research question under an anchor. */
  async researchMapAddQuestion(cwd: string, anchor: string, text: string): Promise<ReaderEnvelope<{ map: ResearchMapFile; question: ResearchQuestion }>> {
    return this.postEnvelope<{ map: ResearchMapFile; question: ResearchQuestion }>('/dsh-reader/research-map/question', { cwd, anchor, text })
  }

  /** Link one paper to one question. */
  async researchMapTag(cwd: string, rel: string, questionId: string, stance: ResearchStance): Promise<ReaderEnvelope<{ map: ResearchMapFile }>> {
    return this.postEnvelope<{ map: ResearchMapFile }>('/dsh-reader/research-map/tag', { cwd, rel, questionId, stance, source: 'manual' })
  }

  /** Render the weekly digest into library/研究地图/周报-<day>.md. */
  async researchMapReport(cwd: string): Promise<ReaderEnvelope<{ file: string }>> {
    return this.postEnvelope<{ file: string }>('/dsh-reader/research-map/report', { cwd })
  }

  /** Start an AI tagging run over read-but-untagged papers. */
  async researchTaggingStart(cwd: string, provider: string, model: string): Promise<ReaderEnvelope<{ job: TaggingJob }>> {
    return this.postEnvelope<{ job: TaggingJob }>('/dsh-reader/research-tagging/start', { cwd, provider, model })
  }

  /** List this workspace's tagging jobs. */
  async researchTaggingJobs(cwd: string): Promise<ReaderEnvelope<{ jobs: TaggingJob[] }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/research-tagging/jobs?${new URLSearchParams({ cwd }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ jobs: TaggingJob[] }>(response)
  }

  /** Propose research questions for one paper (lexical first, model if undecided). */
  async researchSuggest(cwd: string, rel: string, options: { provider?: string; model?: string; attempt?: boolean } = {}): Promise<ReaderEnvelope<{ suggestion: PaperSuggestion | null }>> {
    return this.postEnvelope<{ suggestion: PaperSuggestion | null }>('/dsh-reader/research-suggest', { cwd, rel, ...options })
  }

  /** Batch proposals for the worklist. */
  async researchSuggestBatch(cwd: string, rels: string[], options: { provider?: string; model?: string } = {}): Promise<ReaderEnvelope<{ suggestions: PaperSuggestion[] }>> {
    return this.postEnvelope<{ suggestions: PaperSuggestion[] }>('/dsh-reader/research-suggest/batch', { cwd, rels, ...options })
  }

  /** Read-but-untagged papers worth asking about. */
  async researchSuggestWorklist(cwd: string): Promise<ReaderEnvelope<{ rels: string[] }>> {
    let response: Response
    try {
      response = await fetch(`/dsh-reader/research-suggest/worklist?${new URLSearchParams({ cwd }).toString()}`)
    } catch {
      return { ok: false, error: TRANSPORT_ERROR }
    }
    return decodeEnvelope<{ rels: string[] }>(response)
  }

  /** Record the reader's verdict on a suggestion. */
  async researchSuggestRecord(cwd: string, rel: string, accepted: boolean): Promise<ReaderEnvelope<{ memory: SuggestionMemory }>> {
    return this.postEnvelope<{ memory: SuggestionMemory }>('/dsh-reader/research-suggest/record', { cwd, rel, accepted })
  }

  /** Stop one running tagging job. */
  async researchTaggingStop(cwd: string, jobId: string): Promise<ReaderEnvelope<{ stopped: boolean }>> {
    return this.postEnvelope<{ stopped: boolean }>('/dsh-reader/research-tagging/stop', { cwd, jobId })
  }
}
// ─── recommend SSE ──────────────────────────────────────────────────────────

/**
 * Pipeline stage of one recommend progress frame. Mirrors the host's
 * `RecommendProgress` union — keep the two in sync: an unknown stage used to be
 * dropped by the parser, which left the panel showing nothing but "工作中…"
 * for the whole (slow) translate + arXiv fetch phase.
 */
export type RecommendProgressStage = 'translate' | 'fetch' | 'rank' | 'supplement' | 'finalize'

/** One event of a “find & rank” stream (downloads are a separate call). */
export type RecommendEvent =
  | { kind: 'progress'; stage: RecommendProgressStage; message: string; round?: number; done?: number; total?: number }
  | { kind: 'result'; result: RecommendRoundResult }
  | { kind: 'done' }
  | { kind: 'error'; message: string }

const PROGRESS_STAGES: readonly string[] = ['translate', 'fetch', 'rank', 'supplement', 'finalize']

/** Parse one recommend SSE frame (progress / result / done / error). */
function parseRecommendFrame(frame: string): RecommendEvent | null {
  let event = ''
  let data = ''
  for (const line of frame.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('event:')) event = trimmed.slice(6).trim()
    else if (trimmed.startsWith('data:')) data += trimmed.slice(5).trim()
  }
  if (event === 'done') return { kind: 'done' }
  if (event === 'error') {
    let message = 'recommend failed'
    try {
      const parsed = JSON.parse(data) as { message?: unknown }
      if (typeof parsed.message === 'string') message = parsed.message
    } catch { /* keep fallback */ }
    return { kind: 'error', message }
  }
  let parsed: unknown = null
  try {
    parsed = JSON.parse(data) as unknown
  } catch {
    return null
  }
  const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
  if (event === 'progress') {
    // Unknown stages degrade to 'fetch' instead of dropping the frame: the
    // message is the part the user actually needs to see.
    const raw = typeof record.stage === 'string' ? record.stage : ''
    const stage = (PROGRESS_STAGES.includes(raw) ? raw : 'fetch') as RecommendProgressStage
    return {
      kind: 'progress',
      stage,
      message: typeof record.message === 'string' ? record.message : '',
      round: typeof record.round === 'number' ? record.round : undefined,
      done: typeof record.done === 'number' ? record.done : undefined,
      total: typeof record.total === 'number' ? record.total : undefined,
    }
  }
  if (event === 'result') {
    return { kind: 'result', result: record as unknown as RecommendRoundResult }
  }
  return null
}

/**
 * Parse one background-job SSE frame. The host writes the whole event object as
 * `data`, so an unknown/older frame shape is dropped rather than guessed at.
 */
function parseJobFrame(frame: string): RecommendJobEvent | null {
  let data = ''
  for (const line of frame.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('data:')) data += trimmed.slice(5).trim()
  }
  if (data === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(data) as unknown
  } catch {
    return null
  }
  const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
  const seq = typeof record.seq === 'number' ? record.seq : 0
  if (seq <= 0) return null
  if (record.kind === 'result' && typeof record.result === 'object' && record.result !== null) {
    return { seq, kind: 'result', result: record.result as RecommendRoundResult }
  }
  // One paper of a download batch finished. Dropping this frame (as an early
  // version did) silently loses every saved file's outcome.
  if (record.kind === 'item' && typeof record.item === 'object' && record.item !== null) {
    return { seq, kind: 'item', item: record.item as RecommendPickResult }
  }
  if (record.kind === 'error') {
    return { seq, kind: 'error', message: typeof record.message === 'string' ? record.message : 'recommend failed' }
  }
  if (record.kind === 'stopped') return { seq, kind: 'stopped' }
  if (record.kind === 'done') return { seq, kind: 'done' }
  if (record.kind === 'progress') {
    const raw = (typeof record.progress === 'object' && record.progress !== null ? record.progress : {}) as Record<string, unknown>
    return {
      seq,
      kind: 'progress',
      progress: {
        stage: typeof raw.stage === 'string' ? raw.stage : 'fetch',
        message: typeof raw.message === 'string' ? raw.message : '',
        ...(typeof raw.round === 'number' ? { round: raw.round } : {}),
        ...(typeof raw.completed === 'number' ? { completed: raw.completed } : {}),
        ...(typeof raw.done === 'number' ? { done: raw.done } : {}),
        ...(typeof raw.total === 'number' ? { total: raw.total } : {}),
      },
    }
  }
  return null
}

/**
 * Subscribe to one background job. Breaking this stream (panel closed, page
 * reloaded) detaches the subscriber only: the host keeps running and the next
 * subscription replays the log from `from`.
 */
async function* recommendJobSse(jobId: string, from: number, signal?: AbortSignal): AsyncIterable<RecommendJobEvent> {
  let response: Response
  try {
    response = await fetch('/dsh-reader/recommend/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId, from }),
      signal,
    })
  } catch {
    // An aborted fetch is a normal detach, not a failure worth reporting.
    if (signal !== undefined && signal.aborted) return
    throw new Error(TRANSPORT_ERROR.message)
  }
  if (!response.ok || response.body === null) throw new Error(`recommend stream failed: ${response.status}`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const event = parseJobFrame(frame)
        if (event !== null) yield event
      }
    }
  } finally {
    reader.releaseLock()
  }
}


/** Parse one ask-job frame (the host writes `event:<name>` + `data:<json>`). */
function parseAskJobFrame(frame: string): AskJobEvent | null {
  let data = ''
  for (const line of frame.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('data:')) data += trimmed.slice(5).trim()
  }
  if (data === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(data) as unknown
  } catch {
    return null
  }
  const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
  const seq = typeof record.seq === 'number' ? record.seq : 0
  if (seq <= 0) return null
  switch (record.kind) {
    case 'text':
      return {
        kind: 'text',
        seq,
        text: typeof record.text === 'string' ? record.text : '',
        // The snapshot frame also carries the thinking accumulated so far.
        ...(typeof record.reasoning === 'string' ? { reasoning: record.reasoning } : {}),
      }
    case 'delta':
      return { kind: 'delta', seq, text: typeof record.text === 'string' ? record.text : '' }
    case 'reasoning':
      return { kind: 'reasoning', seq, text: typeof record.text === 'string' ? record.text : '' }
    case 'note': {
      const note = (typeof record.note === 'object' && record.note !== null ? record.note : {}) as Record<string, unknown>
      if (note.kind !== 'retry' && note.kind !== 'empty') return null
      return {
        kind: 'note',
        seq,
        note: {
          kind: note.kind,
          attempt: typeof note.attempt === 'number' ? note.attempt : 0,
          total: typeof note.total === 'number' ? note.total : 0,
          reason: typeof note.reason === 'string' ? note.reason : '',
        },
      }
    }
    case 'done':
      return { kind: 'done', seq }
    case 'stopped':
      return { kind: 'stopped', seq }
    case 'error':
      return { kind: 'error', seq, message: typeof record.message === 'string' ? record.message : 'generation failed' }
    default:
      return null
  }
}

/** Stream one background ask job (SSE: snapshot → deltas → terminal frame). */
async function* askJobSse(jobId: string, signal?: AbortSignal): AsyncIterable<AskJobEvent> {
  let response: Response
  try {
    response = await fetch('/dsh-reader/ask/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId }),
      signal,
    })
  } catch {
    // An aborted fetch is a normal detach, not a failure worth reporting.
    if (signal !== undefined && signal.aborted) return
    throw new Error(TRANSPORT_ERROR.message)
  }
  if (!response.ok || response.body === null) throw new Error(`ask stream failed: ${response.status}`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const event = parseAskJobFrame(frame)
        if (event !== null) yield event
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** POST one recommend request and yield its SSE events. */
async function* recommendSse(payload: Record<string, unknown>, signal?: AbortSignal): AsyncIterable<RecommendEvent> {  let response: Response
  try {
    response = await fetch('/dsh-reader/recommend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (caught) {
    if (signal !== undefined && signal.aborted) {
      yield { kind: 'done' }
      return
    }
    yield { kind: 'error', message: TRANSPORT_ERROR.message }
    return
  }
  if (!response.ok || response.body === null) {
    yield { kind: 'error', message: `recommend failed: ${response.status}` }
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const event = parseRecommendFrame(frame)
        if (event !== null) yield event
      }
    }
  } catch (caught) {
    if (signal !== undefined && signal.aborted) {
      yield { kind: 'done' }
      return
    }
    throw caught
  } finally {
    reader.releaseLock()
  }
}
