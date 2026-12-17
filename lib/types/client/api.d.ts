/**
 * Browser client for the host /dsh-reader routes: typed JSON envelope calls
 * plus the raw PDF byte URL. Same-origin relative fetch (the page and the
 * routes share the webserver).
 * @module dsh-reader/client/api
 */
import type { AnnotationKind, AskMode, AutoOutlineRow, DownloadAfter, LibraryListing, LibrarySearchResult, ModelOption, OcrTask, PdfAnnotationView, ReaderProgress, ReaderReadStatus, RecommenderCandidate, RecommendConfig, RecommendPick, RecommendPickResult, RecommendRoundResult, ReaderEnvelope, ReaderScope, ReaderTemplateKey, ReviewSyncReport } from '../core/types.ts';
import type { ReferenceEntry, ReferenceList } from '../core/references.ts';
import type { KbCollection } from '../core/knowledge.ts';
import type { GlossaryEntry } from '../core/glossary.ts';
import type { CiteGraph, CitedByLibraryItem, CitedByOnlineItem } from '../core/citations.ts';
import type { ReadtimeRecord } from '../core/readtime.ts';
import type { ResearchMapFile, ResearchQuestion, ResearchStance } from '../core/research-map.ts';
import type { TaggingJob } from '../core/research-tagging.ts';
import type { PaperSuggestion, SuggestionMemory } from '../core/research-suggest.ts';
import type { ChatThread } from '../core/chat-history.ts';
import type { RecommendJobEvent, RecommendJobSummary } from '../core/recommend-jobs.ts';
import type { LookupClues } from '../core/lookup.ts';
import type { AskJobEvent, AskJobOwner, AskJobRequest, AskJobSummary } from '../core/ask-jobs.ts';
import type { SeedPaper } from '../core/seeds.ts';
import type { RebuildStartResult, RebuildStatus } from '../core/rebuild.ts';
/** The raw PDF byte URL for one library file (no byte fetching here). */
export declare function fileUrl(cwd: string, path: string): string;
/** One AI stream event from the /dsh-reader/ask SSE route. */
export type AskEvent = {
    kind: 'delta';
    text: string;
} | {
    kind: 'note';
    note: AskStreamNote;
} | {
    kind: 'done';
} | {
    kind: 'error';
    message: string;
};
/**
 * A progress note the host raises while it is still working — a transient
 * upstream failure it is retrying, or an empty completion it is re-asking.
 * Mirrors the host's `AskNote`; the client owns the wording.
 */
export interface AskStreamNote {
    kind: 'retry' | 'empty';
    attempt: number;
    total: number;
    reason: string;
}
/** One event of a whole-library content search stream. */
export type SearchEvent = {
    kind: 'progress';
    stage: 'scan' | 'extract' | 'ai';
    done: number;
    total: number;
    message: string;
} | {
    kind: 'result';
    result: LibrarySearchResult;
} | {
    kind: 'done';
} | {
    kind: 'error';
    message: string;
};
/** Typed reader operations over the wire. */
export declare class ReaderApi {
    /** List one library directory (rel path; '' = library root). */
    list(cwd: string, path?: string): Promise<ReaderEnvelope<LibraryListing>>;
    /** Fetch a PDF's bytes (rejects on HTTP error; caller handles). */
    fetchPdf(cwd: string, path: string): Promise<ArrayBuffer>;
    /**
     * Does one library-relative path still exist?
     *
     * `candidate.inLibrary` is a snapshot taken when the paper was *located* and
     * it is persisted with the result, so a file the reader later deleted (or
     * moved to the trash) keeps advertising “already in the library” and hides
     * the download button for a paper that is no longer there. Ask the host,
     * which stats the file, and only trust the marker when this says yes.
     */
    fileExists(cwd: string, path: string): Promise<boolean>;
    /** Fetch a markdown file's text (rejects on HTTP error; caller handles). */
    fetchText(cwd: string, path: string): Promise<string>;
    /** List the in-place PDF annotations. */
    listAnnotations(cwd: string, pdf: string): Promise<ReaderEnvelope<PdfAnnotationView[]>>;
    /** Write one annotation directly into the PDF. */
    addAnnotation(cwd: string, pdf: string, input: {
        page: number;
        kind: AnnotationKind;
        id: string;
        rect: number[];
        quadpoints?: number[];
        comment?: string;
        quote?: string;
        color?: string;
    }): Promise<ReaderEnvelope<{
        id: string;
        savedAt: number;
    }>>;
    /** Remove one annotation from the PDF. */
    removeAnnotation(cwd: string, pdf: string, id: string): Promise<ReaderEnvelope<{
        removed: boolean;
        savedAt: number;
    }>>;
    /** Update one annotation's /Contents text. */
    updateAnnotation(cwd: string, pdf: string, id: string, contents: string): Promise<ReaderEnvelope<{
        updated: boolean;
        savedAt: number;
    }>>;
    /** List selectable provider/model pairs for the AI sidebar. */
    listModels(): Promise<ModelOption[]>;
    /** Stream one AI ask (translate/elaborate/question/template) as SSE events. */
    ask(payload: {
        provider: string;
        model: string;
        mode: AskMode;
        text: string;
        targetLang?: 'zh' | 'en';
        question?: string;
        scope?: ReaderScope;
        template?: ReaderTemplateKey;
        reasoningEffort?: string;
        history?: Array<{
            role: 'user' | 'assistant';
            content: string;
        }>;
    }, signal?: AbortSignal): AsyncIterable<AskEvent>;
    /** Stream a whole-notes summary into `<pdf>.summary.md`. */
    summarize(payload: {
        cwd: string;
        pdf: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
    }, signal?: AbortSignal): AsyncIterable<AskEvent>;
    /** Extract a continuous page range's plain text via the host (pdf.js). */
    extractText(cwd: string, pdf: string, from: number, to: number): Promise<ReaderEnvelope<{
        totalPages: number;
        text: string;
    }>>;
    /** Recognize one captured PDF region via the host's vision model. */
    recognize(imageDataUrl: string, task: OcrTask, model?: string): Promise<ReaderEnvelope<{
        text: string;
        model: string;
        markdown?: string;
        csv?: string;
        rowCount?: number;
    }>>;
    /** Stream one whole-library content search (SSE: progress → result). */
    searchLibrary(payload: {
        cwd: string;
        query: string;
        useAi: boolean;
        provider: string;
        model: string;
    }, signal?: AbortSignal): AsyncIterable<SearchEvent>;
    /** Stream one “find & download papers into tmp/” round (SSE: progress → result). */
    recommend(payload: {
        cwd: string;
        config: RecommendConfig;
        provider: string;
        model: string;
        reasoningEffort?: string;
    }, signal?: AbortSignal): AsyncIterable<RecommendEvent>;
    /**
     * Launch a search as a BACKGROUND job and return at once.
     *
     * Preferred over `recommend()`: the run belongs to the host, so closing the
     * panel (or reloading the page) no longer stops it. Follow it with
     * `streamRecommendJob`, and re-attach later with `listRecommendJobs`.
     */
    startRecommendJob(payload: {
        cwd: string;
        /** The panel session that owns the run (lets a re-opened panel re-attach). */
        sessionId: string;
        config: RecommendConfig;
        provider: string;
        model: string;
        reasoningEffort?: string;
    }): Promise<ReaderEnvelope<{
        job: RecommendJobSummary;
    }>>;
    /**
     * Launch a download batch as a BACKGROUND job and return at once.
     *
     * Preferred over `downloadPicks()` for the same reason `startRecommendJob` is
     * preferred over `recommend()`: the files keep landing with the panel closed,
     * and several batches (or single papers) may be in flight at the same time.
     */
    startRecommendDownload(payload: {
        cwd: string;
        sessionId: string;
        papers: readonly RecommendPick[];
        /** Optional post-download conveniences (to-read flag, move to 正式/). */
        after?: DownloadAfter;
    }): Promise<ReaderEnvelope<{
        job: RecommendJobSummary;
    }>>;
    /**
     * Subscribe to one background job from sequence `from` (0 = full replay).
     * Aborting the signal only detaches this subscriber — the run keeps going.
     */
    streamRecommendJob(jobId: string, from: number, signal?: AbortSignal): AsyncIterable<RecommendJobEvent>;
    /** The workspace's background runs, newest first. */
    listRecommendJobs(cwd: string): Promise<ReaderEnvelope<{
        jobs: RecommendJobSummary[];
    }>>;
    /**
     * The papers this workspace has READ, as candidate search seeds.
     *
     * Titles come from the file names (paper-inbox convention), so the caller
     * treats them as fuzzy hints, not as citable metadata.
     */
    listRecommendSeeds(cwd: string): Promise<ReaderEnvelope<{
        seeds: SeedPaper[];
    }>>;
    /** Stop a background run (no-op when it already finished). */
    stopRecommendJob(jobId: string): Promise<ReaderEnvelope<{
        stopped: boolean;
    }>>;
    /** Clear the per-workspace recommend recall (previously seen papers return). */
    resetRecall(cwd: string): Promise<ReaderEnvelope<{
        reset: boolean;
    }>>;
    /** Download exactly the picked papers into library/tmp/. */
    downloadPicks(cwd: string, picks: RecommendPick[]): Promise<ReaderEnvelope<{
        items: RecommendPickResult[];
    }>>;
    /**
     * Look a paper up by clue(s): title / arXiv id / DOI / author.
     *
     * Unlike `locatePaper` this is not anchored on a single verbatim title — it
     * queries arXiv + Semantic Scholar + OpenAlex and ranks what comes back
     * against the parsed clues. No model call is made, so it costs nothing.
     */
    lookupPaper(cwd: string, request: {
        raw: string;
        title?: string;
        authors?: string[];
        year?: string;
        arxivId?: string;
        doi?: string;
    }): Promise<ReaderEnvelope<{
        clues: LookupClues;
        candidates: RecommenderCandidate[];
        usedSources: string[];
        failedSources: string[];
        fetched: number;
        emptyReason?: 'cjk-only';
    }>>;
    /** Precise-mode step 1: locate the exact referenced paper (no LLM, cheap). */
    locatePaper(cwd: string, title: string): Promise<ReaderEnvelope<{
        paper: RecommenderCandidate | null;
    }>>;
    /** Precise-mode step 2: analyze the located paper along template dimensions. */
    analyzePaper(target: {
        title: string;
        abstract: string;
        published?: string;
    }, opts: {
        provider: string;
        model: string;
        template?: string;
        signal?: AbortSignal;
        reasoningEffort?: string;
    }): Promise<ReaderEnvelope<{
        text: string;
        template?: string;
    }>>;
    /** Institutional half-auto download, step 1: open in browser + stage. */
    instPrepare(cwd: string, target: {
        title: string;
        doi?: string;
        url?: string;
    }): Promise<ReaderEnvelope<{
        openedUrl: string;
        stagingDir: string;
        openedAt: number;
        instruction: string;
    }>>;
    /** Institutional half-auto download, step 2: collect + rename into tmp/. */
    instCollect(cwd: string, target: {
        title: string;
        source?: string;
        since?: number;
    }): Promise<ReaderEnvelope<{
        downloadedPath: string;
        name: string;
    }>>;
    /** Auto-extract a document outline (host heuristic) when the PDF has none. */
    autoOutline(cwd: string, pdf: string): Promise<ReaderEnvelope<{
        rows: AutoOutlineRow[];
    }>>;
    /** Extract the reference list of a library PDF (host-side text parsing). */
    references(cwd: string, pdf: string): Promise<ReaderEnvelope<ReferenceList>>;
    /** Download one reference's PDF into library/tmp/ (when it has an arXiv id). */
    downloadReference(cwd: string, entry: ReferenceEntry): Promise<ReaderEnvelope<{
        index: number;
        downloadedPath: string | null;
        skippedReason: string | null;
    }>>;
    /** Collect every article + its notes for the knowledge-base view. */
    kbCollect(cwd: string): Promise<ReaderEnvelope<KbCollection>>;
    /** Assemble + write the knowledge-base markdown into library/知识库/. */
    kbGenerate(cwd: string): Promise<ReaderEnvelope<{
        file: string;
        savedAt: number;
        articles: number;
    }>>;
    /** Stream an answer restricted to the read papers' notes (KB ask mode). */
    kbAsk(payload: {
        cwd: string;
        provider: string;
        model: string;
        question: string;
    }, signal?: AbortSignal): AsyncIterable<AskEvent>;
    /** List every glossary entry of one workspace. */
    glossaryList(cwd: string): Promise<ReaderEnvelope<GlossaryEntry[]>>;
    /** Insert or update one glossary term. */
    glossaryUpsert(cwd: string, term: string, definition: string, aliases?: string[]): Promise<ReaderEnvelope<GlossaryEntry>>;
    /** Remove one glossary term. */
    glossaryRemove(cwd: string, term: string): Promise<ReaderEnvelope<{
        removed: boolean;
    }>>;
    /** Build the library-wide citation graph (host: PDF reference text). */
    citations(cwd: string): Promise<ReaderEnvelope<CiteGraph>>;
    /** In-library reverse citations: who cites the given PDF (free, offline). */
    citedByLibrary(cwd: string, pdf: string): Promise<ReaderEnvelope<{
        items: CitedByLibraryItem[];
    }>>;
    /** Open-web reverse citations via OpenAlex: locate by title, list citing works. */
    citedByOnline(cwd: string, title: string): Promise<ReaderEnvelope<{
        located: CitedByOnlineItem | null;
        items: CitedByOnlineItem[];
    }>>;
    /**
     * List the stored ask threads of one document, most recently updated first —
     * a document may own several (see the session picker in the AI sidebar).
     */
    chatList(cwd: string, selected?: string): Promise<ReaderEnvelope<{
        threads: ChatThread[];
    }>>;
    /** Read exactly one stored ask thread by id. */
    chatGet(cwd: string, id: string): Promise<ReaderEnvelope<{
        thread: ChatThread | null;
    }>>;
    /** Persist one ask thread (upsert by its own id). */
    chatSave(cwd: string, thread: ChatThread): Promise<ReaderEnvelope<{
        thread: ChatThread | null;
    }>>;
    /** Rename one stored ask thread. */
    chatRename(cwd: string, id: string, title: string): Promise<ReaderEnvelope<{
        thread: ChatThread | null;
    }>>;
    /**
     * Drop stored ask threads: one by `id`, or every thread of a document when
     * only `selected` is given.
     */
    chatRemove(cwd: string, target: {
        id?: string;
        selected?: string;
    }): Promise<ReaderEnvelope<{
        removed: number;
    }>>;
    /** Read all per-workspace reading progress records. */
    listProgress(cwd: string): Promise<ReaderEnvelope<Record<string, ReaderProgress>>>;
    /** Update one file's reading progress (any subset of status / star / page). */
    setProgress(cwd: string, rel: string, patch: {
        status?: ReaderReadStatus;
        starred?: boolean;
        page?: number;
        backlog?: boolean;
    }): Promise<ReaderEnvelope<ReaderProgress>>;
    /** Read every per-workspace reading-time record. */
    readtimeList(cwd: string): Promise<ReaderEnvelope<{
        records: Record<string, ReadtimeRecord>;
    }>>;
    /** Append active-reading ms to one file's calendar-day bucket. */
    addReadtime(cwd: string, rel: string, date: string, ms: number): Promise<ReaderEnvelope<ReadtimeRecord>>;
    /**
     * Reconcile one directory's review index (正式/评价.md, tmp/待读清单.md).
     *
     * Adds an entry for every article that has none and drops the entries whose
     * article is gone.
     */
    reviewSync(cwd: string, dir: string): Promise<ReaderEnvelope<ReviewSyncReport>>;
    /** Current build-alignment status (staleness of lib/ and web/ against src/). */
    rebuildStatus(): Promise<ReaderEnvelope<RebuildStatus>>;
    /** Start a rebuild of whichever side is behind; returns at once. */
    rebuildStart(): Promise<ReaderEnvelope<RebuildStartResult>>;
    /**
     * Launch a generation as a BACKGROUND job and return at once.
     *
     * Preferred over `ask()`: the run belongs to the host, so closing the panel
     * (or reloading the page) no longer aborts it. Follow it with
     * `streamAskJob`, and re-attach later with `listAskJobs`.
     */
    startAskJob(payload: {
        cwd: string;
        pdf: string;
        /** The slot the run owns: one ask thread, or one single-shot mode. */
        owner: AskJobOwner;
        request: AskJobRequest;
    }): Promise<ReaderEnvelope<{
        job: AskJobSummary;
    }>>;
    /**
     * Launch the whole-notes summarize as a BACKGROUND job.
     *
     * Its own entry point because the host builds the request from the PDF's
     * annotations (the client never sees that text), and the summary file is
     * written by the host when the run settles.
     */
    startSummarizeJob(payload: {
        cwd: string;
        pdf: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
    }): Promise<ReaderEnvelope<{
        job: AskJobSummary;
    }>>;
    /**
     * Watch one background run (SSE). The first frame carries the output so far,
     * so attaching late never loses text. Aborting the signal only detaches this
     * subscriber — the run keeps going.
     */
    streamAskJob(jobId: string, signal?: AbortSignal): AsyncIterable<AskJobEvent>;
    /** This workspace's runs, newest first (what a re-opened panel resumes from). */
    listAskJobs(cwd: string): Promise<ReaderEnvelope<{
        jobs: AskJobSummary[];
    }>>;
    /** Stop a background run (no-op when it already finished). */
    stopAskJob(jobId: string): Promise<ReaderEnvelope<{
        stopped: boolean;
    }>>;
    /** Move a file/directory into another library directory. */
    move(cwd: string, src: string, dst: string): Promise<ReaderEnvelope<{
        path: string;
    }>>;
    /** Copy a file/directory into another library directory. */
    copy(cwd: string, src: string, dst: string): Promise<ReaderEnvelope<{
        path: string;
    }>>;
    /** Promote a staging-area (tmp/) item into its own 正式/ article folder. */
    promote(cwd: string, rel: string): Promise<ReaderEnvelope<{
        path: string;
    }>>;
    /** Move a file/directory into the library recycle bin (soft delete). */
    remove(cwd: string, rel: string): Promise<ReaderEnvelope<{
        path: string;
    }>>;
    /** Permanently delete a trashed file/directory (trash-only). */
    expunge(cwd: string, rel: string): Promise<ReaderEnvelope<{
        path: string;
    }>>;
    /** Write markdown text into a library .md file. */
    writeMarkdown(cwd: string, rel: string, content: string): Promise<ReaderEnvelope<{
        path: string;
    }>>;
    /** Export the current PDF's annotations to `<pdf>.annotations.md`. */
    exportAnnotations(cwd: string, pdf: string): Promise<ReaderEnvelope<{
        file: string;
        savedAt: number;
    }>>;
    /** POST a JSON body and decode the envelope (never throws). */
    /** POST one JSON payload and decode the standard envelope (default `{path}`). */
    private postEnvelope;
    /** Load the workspace's research map (three-level 领域追溯 layer). */
    researchMapGet(cwd: string): Promise<ReaderEnvelope<{
        map: ResearchMapFile;
    }>>;
    /** Replace the whole map (question edits, merges, anchor label changes). */
    researchMapReplace(cwd: string, map: ResearchMapFile): Promise<ReaderEnvelope<{
        map: ResearchMapFile;
    }>>;
    /** Add (or find by exact text) a research question under an anchor. */
    researchMapAddQuestion(cwd: string, anchor: string, text: string): Promise<ReaderEnvelope<{
        map: ResearchMapFile;
        question: ResearchQuestion;
    }>>;
    /** Link one paper to one question. */
    researchMapTag(cwd: string, rel: string, questionId: string, stance: ResearchStance): Promise<ReaderEnvelope<{
        map: ResearchMapFile;
    }>>;
    /** Render the weekly digest into library/研究地图/周报-<day>.md. */
    researchMapReport(cwd: string): Promise<ReaderEnvelope<{
        file: string;
    }>>;
    /** Start an AI tagging run over read-but-untagged papers. */
    researchTaggingStart(cwd: string, provider: string, model: string): Promise<ReaderEnvelope<{
        job: TaggingJob;
    }>>;
    /** List this workspace's tagging jobs. */
    researchTaggingJobs(cwd: string): Promise<ReaderEnvelope<{
        jobs: TaggingJob[];
    }>>;
    /** Propose research questions for one paper (lexical first, model if undecided). */
    researchSuggest(cwd: string, rel: string, options?: {
        provider?: string;
        model?: string;
        attempt?: boolean;
    }): Promise<ReaderEnvelope<{
        suggestion: PaperSuggestion | null;
    }>>;
    /** Batch proposals for the worklist. */
    researchSuggestBatch(cwd: string, rels: string[], options?: {
        provider?: string;
        model?: string;
    }): Promise<ReaderEnvelope<{
        suggestions: PaperSuggestion[];
    }>>;
    /** Read-but-untagged papers worth asking about. */
    researchSuggestWorklist(cwd: string): Promise<ReaderEnvelope<{
        rels: string[];
    }>>;
    /** Record the reader's verdict on a suggestion. */
    researchSuggestRecord(cwd: string, rel: string, accepted: boolean): Promise<ReaderEnvelope<{
        memory: SuggestionMemory;
    }>>;
    /** Stop one running tagging job. */
    researchTaggingStop(cwd: string, jobId: string): Promise<ReaderEnvelope<{
        stopped: boolean;
    }>>;
}
/**
 * Pipeline stage of one recommend progress frame. Mirrors the host's
 * `RecommendProgress` union — keep the two in sync: an unknown stage used to be
 * dropped by the parser, which left the panel showing nothing but "工作中…"
 * for the whole (slow) translate + arXiv fetch phase.
 */
export type RecommendProgressStage = 'translate' | 'fetch' | 'rank' | 'supplement' | 'finalize';
/** One event of a “find & rank” stream (downloads are a separate call). */
export type RecommendEvent = {
    kind: 'progress';
    stage: RecommendProgressStage;
    message: string;
    round?: number;
    done?: number;
    total?: number;
} | {
    kind: 'result';
    result: RecommendRoundResult;
} | {
    kind: 'done';
} | {
    kind: 'error';
    message: string;
};
//# sourceMappingURL=api.d.ts.map