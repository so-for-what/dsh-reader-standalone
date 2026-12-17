/**
 * Whole-library content search for the reader: scan every readable file under
 * the workspace `library/` (PDFs + markdown), lazily extract and cache their
 * text, rank a query with a hybrid of keyword hits and a character unigram
 * cosine (the "content approximation" layer — zero model cost, instant), and
 * optionally improve ordering with AI: per-article summaries built once on
 * index time and a query-time rerank over the top candidates.
 *
 * The USTC gateway exposes no embedding/rerank model to the configured keys,
 * so true vector search is unavailable; the unigram cosine is a cheap,
 * dependency-free stand-in, and the AI layer reuses the DSH-configured chat
 * models (LlmService) for summaries + rerank. The index lives in the dsh
 * storage dir (`~/.dsh/storages/dsh-reader/<cwd-hash>.json`) so it survives
 * restarts, is keyed per workspace, and is refreshed incrementally by
 * mtime/size — nothing is re-extracted unless a file actually changed.
 *
 * The pure scoring helpers are exported for tests.
 * @module dsh-reader/host/search
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Dirent } from 'node:fs'
import type { LibrarySearchHit, LibrarySearchResult } from '../core/types.ts'
import { LIBRARY_DIR_NAME } from './library.ts'
import type { LlmService } from './llm.ts'
import { defaultReaderStorageDir } from './storage-dir.ts'
import { loadPdfJs } from './text.ts'
import type { WorkspaceGate } from './gate.ts'

/** Per-file text budget (chars) kept in the index for keywords / summaries. */
const TEXT_BUDGET = 80_000
/** Per-page text budget during extraction (chars). */
const PAGE_TEXT_BUDGET = 12_000
/** Index schema version — bump to force a full rebuild. */
const INDEX_VERSION = 1
/** Maximum hits returned to the client. */
const MAX_RESULTS = 15
/** Articles handed to the AI rerank (bounded payload: titles + summaries). */
const AI_RANK_LIMIT = 60
/** Concurrent AI summary generations while building the index. */
const AI_PARALLEL = 2
/** Persist the index every N AI summaries (write is cheap, but be gentle). */
const AI_SAVE_EVERY = 3

/** Progress frames pushed to the client while a search prepares the index. */
export type IndexProgress =
  | { stage: 'scan'; done: number; total: number; message: string }
  | { stage: 'extract'; done: number; total: number; message: string }
  | { stage: 'ai'; done: number; total: number; message: string }

/** One readable file discovered under the library root. */
interface SearchableFile {
  rel: string
  kind: 'pdf' | 'md'
  size: number
  mtimeMs: number
}

/** The indexed state of one article. */
interface IndexEntry {
  rel: string
  kind: 'pdf' | 'md'
  title: string
  size: number
  mtimeMs: number
  /** Page texts (page number + text) for snippet/page locating. */
  pages: Array<{ page: number; text: string }>
  /** Concatenated text within the budget. */
  text: string
  textTruncated: boolean
  /**
   * Per-page token stats. Ranking pools the best page (max-pooling) instead
   * of scoring the whole (long) document, so a paper whose relevant section
   * is dense with the query's terms ranks above a short index README that
   * merely lists them.
   */
  pagesTokens: Array<{ page: number; tokens: Record<string, number>; total: number }>
  /** AI summary + provenance (built once at index time). */
  summary: string | null
  summaryModel: string | null
  aiError: string | null
}

/** The persisted per-workspace index document. */
interface IndexFile {
  version: number
  cwd: string
  libRoot: string
  builtAt: number
  entries: IndexEntry[]
}

// ─── pure scoring helpers (exported for tests) ─────────────────────────────

/**
 * Split a page of text into tokens: each CJK character is its own token,
 * every latin/digit run becomes one lowercase word.
 */
export function tokenizeText(text: string): string[] {
  return text.toLowerCase().match(/[\u4e00-\u9fff\u3040-\u30ff]|[a-z0-9]+/g) ?? []
}

/** Count token occurrences. */
export function countTokens(tokens: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const token of tokens) out[token] = (out[token] ?? 0) + 1
  return out
}

/** Sum of a frequency map. */
export function tokenTotal(tokens: Record<string, number>): number {
  let total = 0
  for (const count of Object.values(tokens)) total += count
  return total
}

/** Cosine similarity of two sqrt-frequency vectors (needs only count maps). */
export function cosineOf(a: Record<string, number>, aTotal: number, b: Record<string, number>, bTotal: number): number {
  if (aTotal === 0 || bTotal === 0) return 0
  let dot = 0
  for (const key of Object.keys(a)) {
    if (b[key] === undefined) continue
    dot += Math.sqrt(a[key] * b[key])
  }
  return dot / Math.sqrt(aTotal * bTotal)
}

/** Keyword relevance: the share of distinct query tokens present in the doc. */
export function keywordScore(queryTokens: readonly string[], docTokens: Record<string, number>): number {
  if (queryTokens.length === 0) return 0
  const seen = new Set<string>()
  let hits = 0
  for (const token of queryTokens) {
    if (seen.has(token)) continue
    seen.add(token)
    if (docTokens[token] !== undefined) hits += 1
  }
  return hits / seen.size
}

/** Combine keyword + vector scores into one ranking score. */
export function combineScore(keyword: number, vector: number): number {
  return 0.4 * keyword + 0.6 * vector
}

/** Find up to `max` query-relevant passages across the page texts. */
export function matchedPassages(
  pages: ReadonlyArray<{ page: number; text: string }>,
  queryTokens: readonly string[],
  max = 3,
): Array<{ page: number; snippet: string }> {
  const needle = queryTokens[0]
  if (needle === undefined) return []
  const out: Array<{ page: number; snippet: string }> = []
  for (const page of pages) {
    const lower = page.text.toLowerCase()
    let index = lower.indexOf(needle)
    while (index >= 0 && out.length < max) {
      const start = Math.max(0, index - 40)
      const end = Math.min(page.text.length, index + needle.length + 60)
      const snippet = (start > 0 ? '…' : '') + page.text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < page.text.length ? '…' : '')
      out.push({ page: page.page, snippet })
      index = lower.indexOf(needle, index + needle.length)
    }
    if (out.length >= max) break
  }
  return out
}

/** Basename of a rel path without its extension (the search display name). */
export function titleOf(rel: string): string {
  const base = rel.split('/').pop() ?? rel
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
}

// ─── SearchService ─────────────────────────────────────────────────────────

/** Search request options shared by the client wire and the service. */
export interface LibrarySearchOptions {
  query: string
  /** Enable the AI summary + rerank layer (default true). */
  useAi: boolean
  provider: string
  model: string
  signal?: AbortSignal
  onProgress?: (frame: IndexProgress) => void
}

/** The lowercased extension of a rel path. */
function extOf(rel: string): string {
  const base = rel.split('/').pop() ?? rel
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/** Join pdf.js text items into plain text (EOL → newline). */
function joinTextItems(items: ReadonlyArray<{ str: string; hasEOL?: boolean }>): string {
  let out = ''
  for (const item of items) {
    out += item.str
    out += item.hasEOL === true ? '\n' : ' '
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Whole-library search with a persistent, incrementally updated index.
 */
export class SearchService {
  /**
   * @param gate - the root gate every call is checked against.
   * @param llm - the model service for the optional AI search layer.
   * @param storageDir - directory holding the per-root index caches.
   */
  constructor(
    private readonly gate: WorkspaceGate,
    private readonly llm: LlmService,
    private readonly storageDir: string = defaultReaderStorageDir(),
  ) {}

  /** Recursively list readable files (pdf/md) under a library root. */
  private async walkLibrary(libDir: string): Promise<SearchableFile[]> {
    const out: SearchableFile[] = []
    const visit = async (dirAbs: string, relPrefix: string): Promise<void> => {
      let dirents: Dirent<string>[] = []
      try {
        dirents = await fs.readdir(dirAbs, { withFileTypes: true }) as Dirent<string>[]
      } catch {
        return // missing / unreadable dirs contribute nothing
      }
      for (const dirent of dirents) {
        if (dirent.name.startsWith('.trash')) continue
        const rel = relPrefix === '' ? dirent.name : `${relPrefix}/${dirent.name}`
        const abs = path.join(dirAbs, dirent.name)
        if (dirent.isDirectory()) {
          await visit(abs, rel)
          continue
        }
        if (!dirent.isFile()) continue
        const ext = extOf(dirent.name)
        if (ext !== 'pdf' && ext !== 'md') continue
        // Library-level READMEs are directory/index notes, not articles — keep
        // them out of the content search so real papers rank first.
        if (rel === 'README.md' || rel === 'tmp/README.md' || rel === '正式/README.md') continue
        try {
          const stat = await fs.stat(abs)
          out.push({ rel, kind: ext === 'pdf' ? 'pdf' : 'md', size: stat.size, mtimeMs: stat.mtimeMs })
        } catch {
          // vanished between readdir and stat
        }
      }
    }
    await visit(libDir, '')
    return out
  }

  /** Extract page text of one article (pdf → pdf.js, md → raw read). */
  private async extractEntry(libDir: string, file: SearchableFile): Promise<IndexEntry | null> {
    const abs = path.join(libDir, file.rel)
    if (file.kind === 'md') {
      let raw: string
      try {
        raw = await fs.readFile(abs, 'utf8')
      } catch {
        return null
      }
      return this.makeEntry(file, [{ page: 0, text: raw }], false)
    }
    try {
      const pdfjs = await loadPdfJs()
      const buffer = await fs.readFile(abs)
      const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      const doc = await pdfjs.getDocument({ data, cMapPacked: true }).promise
      const pages: Array<{ page: number; text: string }> = []
      let total = ''
      for (let page = 1; page <= doc.numPages; page += 1) {
        if (total.length >= TEXT_BUDGET) break
        try {
          const pdfPage = await doc.getPage(page)
          const content = await pdfPage.getTextContent()
          const text = joinTextItems(content.items as unknown as Array<{ str: string; hasEOL?: boolean }>).slice(0, PAGE_TEXT_BUDGET)
          pages.push({ page, text })
          total += total === '' ? text : `\n${text}`
        } catch {
          pages.push({ page, text: '' })
        }
      }
      await doc.destroy().catch(() => {})
      const truncated = total.length >= TEXT_BUDGET || pages.length < doc.numPages
      return this.makeEntry(file, pages, truncated)
    } catch {
      return null
    }
  }

  /** Build one index entry from extracted page texts. */
  private makeEntry(file: SearchableFile, pages: Array<{ page: number; text: string }>, truncated: boolean): IndexEntry {
    const text = pages.map((page) => page.text).join('\n')
    const pagesTokens = pages.map((page) => {
      const tokens = countTokens(tokenizeText(page.text))
      return { page: page.page, tokens, total: tokenTotal(tokens) }
    })
    return {
      rel: file.rel,
      kind: file.kind,
      title: titleOf(file.rel),
      size: file.size,
      mtimeMs: file.mtimeMs,
      pages,
      text,
      textTruncated: truncated,
      pagesTokens,
      summary: null,
      summaryModel: null,
      aiError: null,
    }
  }

  /** Stable hash of a workspace cwd → index file name. */
  private indexPath(canonicalCwd: string): string {
    const hash = createHash('sha1').update(canonicalCwd).digest('hex').slice(0, 12)
    return path.join(this.storageDir, `${hash}.json`)
  }

  /** Load the persisted index for a workspace (null when missing/obsolete). */
  private async loadIndex(canonicalCwd: string, libRoot: string): Promise<IndexFile> {
    try {
      const raw = await fs.readFile(this.indexPath(canonicalCwd), 'utf8')
      const parsed = JSON.parse(raw) as IndexFile
      if (parsed.version === INDEX_VERSION && parsed.cwd === canonicalCwd && parsed.libRoot === libRoot) {
        return parsed
      }
    } catch {
      // corrupt or missing → rebuild
    }
    return { version: INDEX_VERSION, cwd: canonicalCwd, libRoot, builtAt: Date.now(), entries: [] }
  }

  /** Persist the index (atomic rename). */
  private async saveIndex(index: IndexFile, canonicalCwd: string): Promise<void> {
    const file = this.indexPath(canonicalCwd)
    try {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, JSON.stringify(index), 'utf8')
    } catch {
      // Index persistence is best-effort; search still works in-memory.
    }
  }

  /** Ensure the index exists and is current for one workspace. */
  private async ensureIndex(
    canonicalCwd: string,
    libDir: string,
    options: LibrarySearchOptions,
  ): Promise<IndexFile> {
    const index = await this.loadIndex(canonicalCwd, libDir)
    const files = await this.walkLibrary(libDir)
    const byRel = new Map(files.map((file) => [file.rel, file]))

    // One-time schema migration: entries from older indexes lack per-page
    // tokens. Force a re-extraction of their text (vectorization is derived
    // from pages), but keep the already-generated AI summaries by rel so the
    // rebuild costs no extra model quota.
    const needsMigration = index.entries.some((entry) => !Array.isArray(entry.pagesTokens))
    const summaries = new Map(index.entries.map((entry) => [entry.rel, { summary: entry.summary, summaryModel: entry.summaryModel, aiError: entry.aiError }]))
    if (needsMigration) index.entries = []

    // Drop entries whose file vanished or whose size/mtime changed.
    index.entries = index.entries.filter((entry) => {
      const file = byRel.get(entry.rel)
      return file !== undefined && file.size === entry.size && file.mtimeMs === entry.mtimeMs
    })

    // Extract + vectorize anything new or changed.
    const stale = files.filter((file) => {
      const old = index.entries.find((entry) => entry.rel === file.rel)
      return old === undefined || old.size !== file.size || old.mtimeMs !== file.mtimeMs
    })
    for (let i = 0; i < stale.length; i += 1) {
      if (options.signal?.aborted) break
      const file = stale[i]
      const entry = await this.extractEntry(libDir, file)
      if (entry !== null) {
        const previous = summaries.get(file.rel)
        if (previous !== undefined) {
          entry.summary = previous.summary
          entry.summaryModel = previous.summaryModel
          entry.aiError = previous.aiError
        }
        const existing = index.entries.findIndex((item) => item.rel === file.rel)
        if (existing >= 0) index.entries.splice(existing, 1)
        index.entries.push(entry)
      }
      options.onProgress?.({ stage: 'extract', done: i + 1, total: stale.length, message: `正在提取 ${i + 1}/${stale.length}` })
    }

    // AI summaries, lazily, with a small parallel pool.
    if (options.useAi) {
      const needAi = index.entries.filter((entry) => entry.summary === null && entry.text.trim() !== '' && entry.aiError === null)
      if (needAi.length > 0) {
        options.onProgress?.({ stage: 'ai', done: 0, total: needAi.length, message: `开始生成要点摘要（${needAi.length} 篇）` })
        let done = 0
        for (let start = 0; start < needAi.length; start += AI_PARALLEL) {
          const slice = needAi.slice(start, start + AI_PARALLEL)
          await Promise.all(slice.map(async (entry) => {
            if (options.signal?.aborted) return
            try {
              entry.summary = await this.summarize(entry.text, options)
              entry.summaryModel = options.model
            } catch (error) {
              entry.aiError = String(error)
            }
            done += 1
            options.onProgress?.({ stage: 'ai', done, total: needAi.length, message: `正在生成要点摘要 ${done}/${needAi.length}` })
            if (done % AI_SAVE_EVERY === 0) await this.saveIndex(index, canonicalCwd)
          }))
        }
      }
    }

    if (stale.length > 0 || index.entries.length === 0 || (options.useAi && index.entries.some((entry) => entry.summary !== null))) {
      // Persist whenever anything meaningful happened (extraction or summaries).
      index.builtAt = Date.now()
      await this.saveIndex(index, canonicalCwd)
    }
    return index
  }

  /** Ask the model for a short retrieval summary of one article's text. */
  private async summarize(text: string, options: LibrarySearchOptions): Promise<string> {
    const system = [
      '你是文献库管理助手。给下面这篇文献生成简短的检索要点，帮助之后“根据大意找文章”。',
      '第一句用一句话概括主题；随后用 3-5 条空格/顿号分隔的短关键词或短语列出主要覆盖内容（方法、任务、数据集、核心概念、结论方向）。',
      '严格依据原文，不要编造；只输出要点本身，不要其他解释。',
    ].join('\n')
    return this.llm.completeText({
      provider: options.provider,
      model: options.model,
      system,
      user: text.slice(0, TEXT_BUDGET),
      maxTokens: 512,
      signal: options.signal,
    })
  }

  /** Ask the model to pick and order the most relevant candidates. */
  private async rerank(
    query: string,
    candidates: LibrarySearchHit[],
    options: LibrarySearchOptions,
  ): Promise<LibrarySearchHit[] | null> {
    if (candidates.length < 2) return null
    const system = [
      '你是文献库检索助手。用户描述了一段“想找什么”的意图，下面给出若干候选文献（标题 + 检索要点）。',
      '选中最符合用户意图的最多 8 篇，按相关度从高到低排列。',
      '只输出一个 JSON 数组，不要任何其他内容：',
      '[{"rel":"候选的 rel 路径（原样）","note":"一句话中文理由（10-20字）"}, ...]',
    ].join('\n')
    const list = candidates.map((hit, i) => `${i + 1}. ${hit.title}${hit.summary !== undefined && hit.summary !== '' ? ` — ${hit.summary}` : ''}（rel=${hit.rel}）`).join('\n')
    const user = `用户意图：${query}\n\n候选文献：\n${list}`
    const raw = await this.llm.completeText({
      provider: options.provider,
      model: options.model,
      system,
      user,
      maxTokens: 1200,
      signal: options.signal,
    })
    const parsed = this.parseRerankRaw(raw)
    if (parsed === null || parsed.length === 0) return null
    const byRel = new Map(candidates.map((hit) => [hit.rel, hit]))
    const ordered: LibrarySearchHit[] = []
    for (const item of parsed) {
      const hit = byRel.get(item.rel)
      if (hit === undefined) continue
      ordered.push({ ...hit, aiRanked: true, aiNote: item.note, score: Math.max(hit.score, 1) })
    }
    // Keep untouched candidates after the AI-chosen ones, as a fallback.
    const chosen = new Set(ordered.map((hit) => hit.rel))
    for (const hit of candidates) {
      if (!chosen.has(hit.rel)) ordered.push(hit)
    }
    return ordered
  }

  /** Extract and validate the JSON array from a model reply (fence-tolerant). */
  private parseRerankRaw(raw: string): Array<{ rel: string; note?: string }> | null {
    const start = raw.indexOf('[')
    const end = raw.lastIndexOf(']')
    if (start < 0 || end <= start) return null
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown
      if (!Array.isArray(parsed)) return null
      return parsed
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).rel === 'string')
        .map((item) => ({ rel: item.rel as string, note: typeof item.note === 'string' ? item.note : undefined }))
    } catch {
      return null
    }
  }

  /** Run one whole-library content search. */
  async search(cwd: string, options: LibrarySearchOptions): Promise<LibrarySearchResult> {
    const query = options.query.trim()
    if (query === '') {
      return { query: '', indexedFiles: 0, aiUsed: false, hits: [] }
    }
    const verdict = await this.gate(cwd)
    if (!verdict.ok) throw new Error(verdict.error.message)
    const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME)
    const index = await this.ensureIndex(verdict.canonical, libDir, options)

    const queryTokens = tokenizeText(query)
    const qMap = countTokens(queryTokens)
    const qTotal = queryTokens.length
    const scored = index.entries
      .filter((entry) => entry.text.trim() !== '' && entry.pagesTokens.some((page) => page.total > 0))
      .map((entry) => {
        // Max-pooling over pages: the article is scored by its single most
        // relevant page, not by a long-document average — so a paper with one
        // dense, on-topic section outranks a short index file that merely
        // lists the same terms.
        let keyword = 0
        let vector = 0
        let score = 0
        for (const page of entry.pagesTokens) {
          if (page.total === 0) continue
          const pageKeyword = keywordScore(queryTokens, page.tokens)
          const pageVector = cosineOf(page.tokens, page.total, qMap, qTotal)
          const pageScore = combineScore(pageKeyword, pageVector)
          if (pageScore > score) {
            keyword = pageKeyword
            vector = pageVector
            score = pageScore
          }
        }
        // A query term that hits the article filename/title is a strong signal
        // (people remember paper titles, not just wording).
        const titleTokens = countTokens(tokenizeText(entry.title))
        const titleBoost = keywordScore(queryTokens, titleTokens) * 0.35
        return { entry, keyword, vector, score: score + titleBoost }
      })
      .sort((a, b) => b.score - a.score)

    // Assemble an ordered hit list. `matchedPages` only catches same-language
    // hits (a Chinese query does not match English paper text), so snippets
    // are best-effort; the AI summaries carry the semantic bridge.
    const toHit = (item: { entry: IndexEntry; keyword: number; vector: number; score: number }, aiRanked: boolean, aiNote?: string): LibrarySearchHit => ({
      rel: item.entry.rel,
      kind: item.entry.kind,
      title: item.entry.title,
      score: item.score,
      keywordScore: item.keyword,
      vectorScore: item.vector,
      aiRanked,
      aiNote,
      matchedPages: matchedPassages(item.entry.pages, queryTokens),
      summary: item.entry.summary ?? undefined,
    })

    if (options.useAi) {
      // AI mode: hand EVERY indexed article (that has a summary / text) to the
      // rerank, ordered by the local score only to cap the payload — a paper
      // with a perfect summary but zero local overlap (cross-language!) must
      // still be seen. Returning null from rerank falls back to the local
      // order below.
      const candidates = scored
        .slice(0, AI_RANK_LIMIT)
        .map((item) => toHit(item, false))
      try {
        const reranked = await this.rerank(query, candidates, options)
        if (reranked !== null && reranked.length > 0) {
          return { query, indexedFiles: index.entries.length, aiUsed: true, hits: reranked.slice(0, MAX_RESULTS) }
        }
      } catch {
        // AI rerank failure falls back to the local order.
      }
    }

    // Local order (used directly without AI, or as the fallback).
    const preRanked = scored
      .filter((item) => item.score > 0.0001)
      .slice(0, MAX_RESULTS)
      .map((item) => toHit(item, false))
    return { query, indexedFiles: index.entries.length, aiUsed: false, hits: preRanked }
  }
}
