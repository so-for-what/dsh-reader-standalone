/**
 * Suggestion service (host): given a paper the reader just finished, propose which
 * research questions it answers.
 *
 * Two paths, cheapest first:
 *
 * 1. **Lexical** (`scoreQuestions`) — zero model quota, instant. Works because the
 *    questions are dense in the same domain terms the abstracts use, bridged by
 *    the cross-language term table.
 * 2. **Model** — only when the lexical result is genuinely undecided
 *    (`needsModelHelp`), and only over ONE paper, so it stays cheap. It reuses the
 *    AI tagger's assumptions: pick among existing questions only, never claim
 *    "supports".
 *
 * Nothing here writes the map. Accepting a suggestion is a separate, explicit
 * client action — the map is the reader's research judgement and must not be
 * edited behind their back.
 * @module dsh-reader/host/research-suggest
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  emptySuggestionMemory,
  needsModelHelp,
  parseSuggestionMemory,
  recordAcceptance,
  recordAsk,
  recordRejection,
  scoreQuestions,
  shouldSuggest,
  untaggedReadPapers,
  type PaperSuggestion,
  type SuggestionMemory,
} from '../core/research-suggest.ts'
import { buildTaggingPrompt, parseTaggingResult } from '../core/research-tagging.ts'
import type { ResearchMapFile } from '../core/research-map.ts'
import type { LlmService } from './llm.ts'
import type { ReadtimeService } from './readtime.ts'
import type { ResearchMapService } from './research-map.ts'
import type { TextService } from './text.ts'
import { defaultReaderStorageDir } from './storage-dir.ts'

/** Collaborators a suggestion needs. */
export interface SuggestionDeps {
  llm: LlmService
  text: TextService
  readtime: ReadtimeService
  researchMap: ResearchMapService
}

/**
 * Suggestion service: memory persistence + the two scoring paths.
 */
export class ResearchSuggestService {
  /**
   * @param deps - model, text, readtime and map collaborators.
   * @param storageDir - where the interruption memory lives.
   */
  constructor(
    private readonly deps: SuggestionDeps,
    private readonly storageDir: string = defaultReaderStorageDir(),
  ) {}

  private memoryPath(cwd: string): string {
    // Per-workspace: what was asked about in one library says nothing about another.
    const hash = Buffer.from(cwd).toString('base64url').slice(0, 12)
    return path.join(this.storageDir, `suggest-memory-${hash}.json`)
  }

  /** Load one workspace's interruption memory. */
  async memory(cwd: string): Promise<SuggestionMemory> {
    try {
      const raw = await fs.readFile(this.memoryPath(cwd), 'utf8')
      return parseSuggestionMemory(JSON.parse(raw))
    } catch {
      return emptySuggestionMemory()
    }
  }

  private async saveMemory(cwd: string, memory: SuggestionMemory): Promise<void> {
    try {
      await fs.mkdir(this.storageDir, { recursive: true })
      await fs.writeFile(this.memoryPath(cwd), JSON.stringify(memory), 'utf8')
    } catch {
      // best-effort: a lost memory never breaks reading (worst case it asks again)
    }
  }

  /**
   * Should the automatic trigger ask about this paper, and if so what?
   *
   * Returns null when it must stay quiet (already tagged, already asked twice,
   * rejected, or the user has been dismissing suggestions in a row).
   */
  async suggestFor(
    cwd: string,
    rel: string,
    options: { provider?: string; model?: string; signal?: AbortSignal; attempt?: boolean } = {},
  ): Promise<PaperSuggestion | null> {
    const map = await this.deps.researchMap.load(cwd)
    const memory = await this.memory(cwd)
    // `attempt: false` lets the client ask "what would you suggest" for a batch
    // view without consuming an ask credit.
    if (options.attempt !== false && !shouldSuggest(rel, map, memory)) return null
    if (options.attempt === false && map.papers[rel] !== undefined) return null

    const suggestion = await this.compute(cwd, rel, map, options)
    if (suggestion === null) return null
    if (options.attempt !== false) {
      await this.saveMemory(cwd, recordAsk(memory, rel))
    }
    return suggestion
  }

  /** Batch suggestions for the worklist (map panel / reader toolbar). */
  async suggestMany(
    cwd: string,
    rels: readonly string[],
    options: { provider?: string; model?: string; signal?: AbortSignal } = {},
  ): Promise<PaperSuggestion[]> {
    const map = await this.deps.researchMap.load(cwd)
    const out: PaperSuggestion[] = []
    for (const rel of rels) {
      if (map.papers[rel] !== undefined) continue
      const suggestion = await this.compute(cwd, rel, map, options)
      if (suggestion !== null) out.push(suggestion)
    }
    return out
  }

  /** The worklist: read-but-untagged papers worth asking about. */
  async worklist(cwd: string): Promise<string[]> {
    const map = await this.deps.researchMap.load(cwd)
    const records = await this.deps.readtime.list(cwd)
    const candidates = untaggedReadPapers(map, records)
    // Reading time outlives the file: moving a paper to another folder (or
    // trashing it) leaves the old rel in the readtime store forever. Offering
    // those in the worklist produces suggestions the user cannot act on — and,
    // worse, they scored against the FILE NAME alone, which looks like the
    // feature returning nonsense. Keep only paths that still resolve.
    const live: string[] = []
    for (const rel of candidates) {
      if (await this.readHead(cwd, rel) !== null) live.push(rel)
    }
    return live
  }

  /** Record the reader's verdict on a suggestion (memory + streak bookkeeping). */
  async record(cwd: string, rel: string, accepted: boolean): Promise<SuggestionMemory> {
    const memory = await this.memory(cwd)
    const next = accepted ? recordAcceptance(memory, rel) : recordRejection(memory, rel)
    await this.saveMemory(cwd, next)
    return next
  }

  /** Score one paper: lexical first, model only when genuinely undecided. */
  private async compute(
    cwd: string,
    rel: string,
    map: ResearchMapFile,
    options: { provider?: string; model?: string; signal?: AbortSignal },
  ): Promise<PaperSuggestion | null> {
    if (map.questions.length === 0) return null // nothing to propose against
    const text = await this.readHead(cwd, rel)
    if (text === null) return null // scanned PDF / unreadable: nothing to score

    // The first line of page 1 is the title; pass it so title terms weigh double.
    const title = text.split('\n').map((line) => line.trim()).filter((line) => line !== '')[0] ?? baseName(rel)
    const lexical = scoreQuestions(map.questions, text, 3, title)
    if (!needsModelHelp(lexical) || options.provider === undefined || options.model === undefined) {
      return lexical.length === 0 ? null : { rel, suggestions: lexical, via: 'lexical' }
    }

    // Undecided: ask the model about this one paper.
    try {
      const prompt = buildTaggingPrompt([{ rel, title: baseName(rel), abstract: text }], map)
      const raw = await this.deps.llm.completeText({
        provider: options.provider,
        model: options.model,
        system: prompt.system,
        user: prompt.user,
        maxTokens: 220,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      })
      const verdicts = parseTaggingResult(raw, [{ rel, title: baseName(rel), abstract: text }], map.questions)
      const picked = verdicts[0]?.questionIds ?? []
      if (picked.length === 0) {
        // The model found nothing either: fall back to whatever the lexical pass
        // had rather than pretending there is no answer.
        return lexical.length === 0 ? null : { rel, suggestions: lexical, via: 'lexical' }
      }
      const suggestions = picked
        .map((id) => map.questions.find((question) => question.id === id))
        .filter((question): question is NonNullable<typeof question> => question !== undefined)
        .map((question) => ({
          questionId: question.id,
          text: question.text,
          anchorId: question.anchor,
          score: lexical.find((l) => l.questionId === question.id)?.score ?? 0.5,
          matched: lexical.find((l) => l.questionId === question.id)?.matched ?? [],
        }))
      return { rel, suggestions, via: 'model' }
    } catch {
      // A failed model call must not break the suggestion: lexical still stands.
      return lexical.length === 0 ? null : { rel, suggestions: lexical, via: 'lexical' }
    }
  }

  /** Read the head of a paper (title + abstract live on page 1-2). */
  private async readHead(cwd: string, rel: string): Promise<string | null> {
    try {
      const extracted = await this.deps.text.extract(cwd, rel, 1, 2)
      // A missing/unreadable file must yield NO suggestion rather than a
      // filename-only guess: scoring "n0-twam-tactile-world-action-model-2607"
      // produces low, arbitrary numbers that read as the feature being broken.
      if (!extracted.ok) return null
      const text = extracted.value.text.trim()
      return text === '' ? null : text // scanned PDF: no text layer to score
    } catch {
      return null
    }
  }
}

/** Filename without directories or extension. */
function baseName(rel: string): string {
  return (rel.split('/').pop() ?? rel).replace(/\.pdf$/i, '')
}
