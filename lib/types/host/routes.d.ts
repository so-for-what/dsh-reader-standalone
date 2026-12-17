/**
 * /dsh-reader route layer: workspace-gated library listing (JSON envelope),
 * PDF byte serving, the pdf.js worker, and note load/save. Loopback-only like
 * the sibling /aionui-panel routes — a LAN-exposed dsh web must never serve
 * workspace files to unpaired devices.
 * @module dsh-reader/host/routes
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ReaderError } from '../core/types.ts';
import type { AnnotateService } from './annotate.ts';
import type { ChatService } from './chats.ts';
import type { CitedByService } from './cited-by.ts';
import type { CitationService } from './citations.ts';
import type { FileOpsService } from './files.ts';
import type { GlossaryService } from './glossary.ts';
import type { InstitutionalService } from './institutional.ts';
import type { KnowledgeService } from './knowledge.ts';
import type { LibraryService } from './library.ts';
import type { LookupService } from './lookup.ts';
import type { LlmService, AskRequest } from './llm.ts';
import { type NotesService } from './notes.ts';
import type { OcrService } from './ocr.ts';
import type { OutlineService } from './outline.ts';
import type { ProgressService } from './progress.ts';
import type { AskJobOwner } from '../core/ask-jobs.ts';
import type { AskJobService } from './ask-jobs.ts';
import type { RecommendJobService } from './recommend-jobs.ts';
import type { ReviewIndexService } from './review.ts';
import type { ReadtimeService } from './readtime.ts';
import type { RebuildService } from './rebuild.ts';
import type { ResearchMapService } from './research-map.ts';
import type { ResearchTaggingService } from './research-tagging.ts';
import type { ResearchSuggestService } from './research-suggest.ts';
import type { RecommendService } from './recommend.ts';
import type { ReferencesService } from './references.ts';
import type { SearchService } from './search.ts';
import type { TextService } from './text.ts';
/**
 * Validate one background-run request: the generation plus the slot it owns and
 * the document it belongs to.
 *
 * The owner ids come from the client (it mints the thread and turn ids), so the
 * host never has to guess which conversation a run belongs to.
 */
export declare function parseAskStart(payload: unknown): {
    ok: true;
    value: {
        cwd: string;
        pdf: string;
        owner: AskJobOwner;
        request: AskRequest;
    };
} | {
    ok: false;
    error: ReaderError;
};
/**
 * Validate one summarize-job request.
 *
 * Unlike `/ask/start` the generation parameters ARE top-level here: the host
 * builds the prompt from the PDF's annotations, so the client only names the
 * document (and the model to use for it).
 */
export declare function parseSummarizeStart(payload: unknown): {
    ok: true;
    value: {
        cwd: string;
        pdf: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
    };
} | {
    ok: false;
    error: ReaderError;
};
/**
 * Whether an ask-job frame keeps the SSE subscription open.
 *
 * Pure so the allow-list is testable: a progress frame (snapshot, answer
 * delta, chain-of-thought, retry note) keeps the stream open, anything else
 * (done / error / stopped) ends it.
 *
 * `reasoning` is progress, NOT terminal. When it was missing from this list
 * (2026-10-26), the very first thinking chunk closed the SSE connection: the
 * host job kept running to completion, but the panel — still `running` — was
 * left staring at "已输出 4 字思考" with the clock ticking forever.
 */
export declare function isAskJobProgressFrame(kind: string): boolean;
/** One request handler over the `/dsh-reader/*` surface (Node-native shape). */
export type ReaderRouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
/**
 * Build the `/dsh-reader/*` request handler for one library + notes + llm +
 * annotate + ocr service instance.
 *
 * The handler is host-neutral: it takes plain Node request/response objects and
 * every path it answers is already prefixed with `/dsh-reader`, so a host only
 * has to decide *where* to serve it (the dsh adapter registers it on the shared
 * webserver; the standalone server hands it to `http.createServer`).
 *
 * @param library - the gated library filesystem service.
 * @param notes - the gated summary service.
 * @param llm - the model service for the AI sidebar.
 * @param annotate - the in-place PDF annotation service.
 * @param ocr - the region-recognition service (vision models).
 * @param search - the whole-library content search service.
 * @param recommend - the article recommender (fetch/rank/download into tmp/).
 * @param recommendJobs - the background “find papers” run registry (a run must
 *   outlive the browser connection that started it).
 * @param progress - the per-workspace reading-progress store.
 * @param review - the review-index service behind 评价.md / 待读清单.md upkeep.
 * @param askJobs - the background AI-generation registry (a run must outlive the
 *   browser connection that started it).
 * @param rebuild - the build-alignment controller behind the toolbar button.
 * @returns the request handler.
 */
export declare function createReaderHandler(library: LibraryService, notes: NotesService, llm: LlmService, annotate: AnnotateService, text: TextService, files: FileOpsService, outline: OutlineService, ocr: OcrService, search: SearchService, recommend: RecommendService, recommendJobs: RecommendJobService, references: ReferencesService, citations: CitationService, citedBy: CitedByService, knowledge: KnowledgeService, glossary: GlossaryService, progress: ProgressService, readtime: ReadtimeService, researchMap: ResearchMapService, researchTagging: ResearchTaggingService, researchSuggest: ResearchSuggestService, institutional: InstitutionalService, chats: ChatService, review: ReviewIndexService, askJobs: AskJobService, lookup: LookupService, rebuild: RebuildService): ReaderRouteHandler;
//# sourceMappingURL=routes.d.ts.map