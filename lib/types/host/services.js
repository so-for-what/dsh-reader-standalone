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
import { AnnotateService } from "./annotate.js";
import { AskJobService } from "./ask-jobs.js";
import { ChatService } from "./chats.js";
import { CitedByService } from "./cited-by.js";
import { CitationService } from "./citations.js";
import { FileOpsService } from "./files.js";
import { GlossaryService } from "./glossary.js";
import { InstitutionalService } from "./institutional.js";
import { KnowledgeService } from "./knowledge.js";
import { LibraryService } from "./library.js";
import { LookupService } from "./lookup.js";
import { LlmService } from "./llm.js";
import { NotesService } from "./notes.js";
import { OcrService } from "./ocr.js";
import { OutlineService } from "./outline.js";
import { ProgressService } from "./progress.js";
import { ReadtimeService } from "./readtime.js";
import { ResearchMapService } from "./research-map.js";
import { ResearchTaggingService } from "./research-tagging.js";
import { ResearchSuggestService } from "./research-suggest.js";
import { RecommendJobService } from "./recommend-jobs.js";
import { RecommendService } from "./recommend.js";
import { ReferencesService } from "./references.js";
import { ReviewIndexService } from "./review.js";
import { createReaderHandler } from "./routes.js";
import { RebuildService } from "./rebuild.js";
import { SearchService } from "./search.js";
import { TextService } from "./text.js";
/**
 * Build every reader service and the handler that serves them.
 * @param options - host-supplied gate, LLM channel, storage dir and hooks.
 * @returns the handler plus the two registries a host may need to reach.
 */
export function createReaderServices(options) {
    const { gate, storageDir } = options;
    const report = options.onError ?? ((message, detail) => {
        console.error(message, detail);
    });
    const library = new LibraryService(gate);
    const notes = new NotesService(gate);
    const llm = new LlmService(options.llm);
    // Background AI generation: a run belongs to the host, so closing the panel
    // (or the window) stops watching it, not doing it.
    const askJobs = new AskJobService(llm, storageDir, {
        // A summarize run finishes without necessarily having a browser: the file
        // belongs in the library either way.
        onSettled: async (job) => {
            if (job.status !== 'done' || job.request.mode !== 'summarize')
                return;
            const saved = await notes.writeSummary(job.cwd, job.pdf, job.text.trim());
            if (!saved.ok)
                report('[dsh-reader] summary write failed', saved.error.message);
        },
    });
    const annotate = new AnnotateService(gate);
    const text = new TextService(library);
    // The review index watches every library mutation, so 正式/评价.md and
    // tmp/待读清单.md stay in step with the files beside them without the operator
    // remembering to update them.
    const review = new ReviewIndexService(gate);
    // Created before the file ops so they can watch library mutations too: a move
    // migrates the reading-progress / readtime records to the new path, a delete
    // drops them — the stores never keep ghosts and a paper keeps its history
    // across a rename.
    const progress = new ProgressService(gate, storageDir);
    const readtime = new ReadtimeService(gate, storageDir);
    // The transformer is the *pre-write* half of the same job: a save that carries
    // a one-line verdict in either half of the index comes back with the other half
    // filled in, so nothing depends on a later pass to catch up.
    const files = new FileOpsService(gate, [review.observer(), progress.observer(), readtime.observer()], review.transformer());
    const outline = new OutlineService(library);
    const ocr = new OcrService();
    const search = new SearchService(gate, llm, storageDir);
    const recommend = new RecommendService(gate, llm, storageDir);
    // “Find the paper I already know”: no model in the loop, three public indexes.
    const lookup = new LookupService(gate);
    // Background “find papers” runs: the recommender itself is stateless, this
    // registry keeps a run alive (and re-attachable) after its panel is gone.
    const recommendJobs = new RecommendJobService(recommend, storageDir, options.onRecommendSettled, {
        // Record the landing itself: the staging list has to know about a paper
        // even when the user asked for no post-download step at all.
        onLanded: async (cwd, rel, meta) => {
            await review.recordDownload(cwd, rel, meta);
        },
        onSaved: async (cwd, rel, after, meta) => {
            let finalRel = rel;
            if (after.promote === true) {
                const moved = await files.promote(cwd, rel);
                if (moved.ok) {
                    finalRel = moved.value.path;
                    // The file operation can only derive a title from the filename; use
                    // the real one the candidate carried, now that the entry exists.
                    await review.retitle(cwd, finalRel, meta.title ?? '');
                }
            }
            if (after.backlog === true) {
                // Mark the path the file ACTUALLY has now, and never let this step hide a
                // successful download (or the promotion that already happened).
                try {
                    await progress.upsert(cwd, finalRel, { backlog: true });
                }
                catch {
                    // The file is already where it belongs; a queue flag is not worth failing.
                }
            }
            return finalRel === rel ? null : finalRel;
        },
    });
    const references = new ReferencesService(library, gate);
    const citations = new CitationService(gate, references);
    const citedBy = new CitedByService(gate, citations);
    const researchMap = new ResearchMapService(gate, storageDir);
    // AI tagging: the model spends the user's quota, so the panel passes the
    // provider/model explicitly (same contract as the recommend panel).
    const researchTagging = new ResearchTaggingService({ llm, text, readtime, researchMap }, storageDir);
    // Question suggestions: lexical by default (free), model only when undecided.
    const researchSuggest = new ResearchSuggestService({ llm, text, readtime, researchMap }, storageDir);
    const glossary = new GlossaryService(gate, storageDir);
    const knowledge = new KnowledgeService(gate, progress, llm);
    const institutional = new InstitutionalService(gate);
    const chats = new ChatService(gate, storageDir);
    // Build alignment: no gate (it touches this package's own tree, not library
    // content) and no timers (staleness is re-read when the toolbar asks).
    const rebuild = new RebuildService();
    const handler = createReaderHandler(library, notes, llm, annotate, text, files, outline, ocr, search, recommend, recommendJobs, references, citations, citedBy, knowledge, glossary, progress, readtime, researchMap, researchTagging, researchSuggest, institutional, chats, review, askJobs, lookup, rebuild);
    return { handler, llm, askJobs, recommendJobs, rebuild };
}
