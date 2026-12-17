/**
 * Service assembly shared by every reader host.
 *
 * The dsh plugin and the standalone server wire up *the same* set of services;
 * the only things that differ are where the roots come from, which LLM channel
 * is used, and who (if anyone) listens for a settled background run. Keeping one
 * assembly function means the two hosts cannot drift apart — a service added
 * here appears in both, and a hook contract changed here changes once.
 *
 * @module dsh-reader/host/services
 */

import type { RecommendJob } from '../core/recommend-jobs.ts'
import { AnnotateService } from './annotate.ts'
import { AskJobService } from './ask-jobs.ts'
import { ChatService } from './chats.ts'
import { CitedByService } from './cited-by.ts'
import { CitationService } from './citations.ts'
import { FileOpsService } from './files.ts'
import type { WorkspaceGate } from './gate.ts'
import { GlossaryService } from './glossary.ts'
import { InstitutionalService } from './institutional.ts'
import { KnowledgeService } from './knowledge.ts'
import { LibraryService } from './library.ts'
import { LookupService } from './lookup.ts'
import type { LlmChannel } from './llm-channel.ts'
import { LlmService } from './llm.ts'
import { NotesService } from './notes.ts'
import { OcrService } from './ocr.ts'
import { OutlineService } from './outline.ts'
import { ProgressService } from './progress.ts'
import { ReadtimeService } from './readtime.ts'
import { ResearchMapService } from './research-map.ts'
import { ResearchTaggingService } from './research-tagging.ts'
import { ResearchSuggestService } from './research-suggest.ts'
import { RecommendJobService } from './recommend-jobs.ts'
import { RecommendService } from './recommend.ts'
import { ReferencesService } from './references.ts'
import { ReviewIndexService } from './review.ts'
import { createReaderHandler, type ReaderRouteHandler } from './routes.ts'
import { RebuildService } from './rebuild.ts'
import { SearchService } from './search.ts'
import { TextService } from './text.ts'

/** Host-supplied collaborators for one reader instance. */
export interface ReaderServicesOptions {
  /** Root gate every file operation is checked against. */
  gate: WorkspaceGate
  /** Model runtime the AI features call. */
  llm: LlmChannel
  /** Directory holding the reader's state (progress, glossary, chat, index). */
  storageDir: string
  /**
   * Called once per settled “find papers” run. A dsh host forwards it to the
   * notification plugin; a standalone host may ignore it. Deliberately optional
   * and plain — the registry must not know whether anyone is listening.
   */
  onRecommendSettled?: (job: RecommendJob) => void
  /** Where non-fatal failures (a failed summary write) are reported. */
  onError?: (message: string, detail?: unknown) => void
}

/** The wired services plus the HTTP handler that exposes them. */
export interface ReaderServices {
  /** Host-neutral `/dsh-reader/*` request handler. */
  handler: ReaderRouteHandler
  /** Model service (the reader's own wrapper over the channel). */
  llm: LlmService
  /** Background AI-generation registry. */
  askJobs: AskJobService
  /** Background “find papers” registry. */
  recommendJobs: RecommendJobService
  /** Build-alignment controller (staleness + on-demand rebuild). */
  rebuild: RebuildService
}

/**
 * Build every reader service and the handler that serves them.
 * @param options - host-supplied gate, LLM channel, storage dir and hooks.
 * @returns the handler plus the two registries a host may need to reach.
 */
export function createReaderServices(options: ReaderServicesOptions): ReaderServices {
  const { gate, storageDir } = options
  const report = options.onError ?? ((message: string, detail?: unknown): void => {
    console.error(message, detail)
  })

  const library = new LibraryService(gate)
  const notes = new NotesService(gate)
  const llm = new LlmService(options.llm)
  // Background AI generation: a run belongs to the host, so closing the panel
  // (or the window) stops watching it, not doing it.
  const askJobs = new AskJobService(llm, storageDir, {
    // A summarize run finishes without necessarily having a browser: the file
    // belongs in the library either way.
    onSettled: async (job) => {
      if (job.status !== 'done' || job.request.mode !== 'summarize') return
      const saved = await notes.writeSummary(job.cwd, job.pdf, job.text.trim())
      if (!saved.ok) report('[dsh-reader] summary write failed', saved.error.message)
    },
  })
  const annotate = new AnnotateService(gate)
  const text = new TextService(library)
  // The review index watches every library mutation, so 正式/评价.md and
  // tmp/待读清单.md stay in step with the files beside them without the operator
  // remembering to update them.
  const review = new ReviewIndexService(gate)
  // Created before the file ops so they can watch library mutations too: a move
  // migrates the reading-progress / readtime records to the new path, a delete
  // drops them — the stores never keep ghosts and a paper keeps its history
  // across a rename.
  const progress = new ProgressService(gate, storageDir)
  const readtime = new ReadtimeService(gate, storageDir)
  // The transformer is the *pre-write* half of the same job: a save that carries
  // a one-line verdict in either half of the index comes back with the other half
  // filled in, so nothing depends on a later pass to catch up.
  const files = new FileOpsService(gate, [review.observer(), progress.observer(), readtime.observer()], review.transformer())
  const outline = new OutlineService(library)
  const ocr = new OcrService()
  const search = new SearchService(gate, llm, storageDir)
  const recommend = new RecommendService(gate, llm, storageDir)
  // “Find the paper I already know”: no model in the loop, three public indexes.
  const lookup = new LookupService(gate)
  // Background “find papers” runs: the recommender itself is stateless, this
  // registry keeps a run alive (and re-attachable) after its panel is gone.
  const recommendJobs = new RecommendJobService(recommend, storageDir, options.onRecommendSettled, {
    // Record the landing itself: the staging list has to know about a paper
    // even when the user asked for no post-download step at all.
    onLanded: async (cwd, rel, meta) => {
      await review.recordDownload(cwd, rel, meta)
    },
    onSaved: async (cwd, rel, after, meta) => {
      let finalRel = rel
      if (after.promote === true) {
        const moved = await files.promote(cwd, rel)
        if (moved.ok) {
          finalRel = moved.value.path
          // The file operation can only derive a title from the filename; use
          // the real one the candidate carried, now that the entry exists.
          await review.retitle(cwd, finalRel, meta.title ?? '')
        }
      }
      if (after.backlog === true) {
        // Mark the path the file ACTUALLY has now, and never let this step hide a
        // successful download (or the promotion that already happened).
        try {
          await progress.upsert(cwd, finalRel, { backlog: true })
        } catch {
          // The file is already where it belongs; a queue flag is not worth failing.
        }
      }
      return finalRel === rel ? null : finalRel
    },
  })
  const references = new ReferencesService(library, gate)
  const citations = new CitationService(gate, references)
  const citedBy = new CitedByService(gate, citations)
  const researchMap = new ResearchMapService(gate, storageDir)
  // AI tagging: the model spends the user's quota, so the panel passes the
  // provider/model explicitly (same contract as the recommend panel).
  const researchTagging = new ResearchTaggingService({ llm, text, readtime, researchMap }, storageDir)
  // Question suggestions: lexical by default (free), model only when undecided.
  const researchSuggest = new ResearchSuggestService({ llm, text, readtime, researchMap }, storageDir)
  const glossary = new GlossaryService(gate, storageDir)
  const knowledge = new KnowledgeService(gate, progress, llm)
  const institutional = new InstitutionalService(gate)
  const chats = new ChatService(gate, storageDir)
  // Build alignment: no gate (it touches this package's own tree, not library
  // content) and no timers (staleness is re-read when the toolbar asks).
  const rebuild = new RebuildService()

  const handler = createReaderHandler(library, notes, llm, annotate, text, files, outline, ocr, search, recommend, recommendJobs, references, citations, citedBy, knowledge, glossary, progress, readtime, researchMap, researchTagging, researchSuggest, institutional, chats, review, askJobs, lookup, rebuild)
  return { handler, llm, askJobs, recommendJobs, rebuild }
}
