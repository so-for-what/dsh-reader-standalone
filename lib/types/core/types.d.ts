/**
 * dsh-reader shared pure types: the JSON envelope, error taxonomy, and the
 * library entry shape exchanged between the host half and the browser half.
 * Both programs compile this module; keep it free of Node and DOM APIs.
 * @module dsh-reader/core/types
 */
/** Stable provider-neutral error codes for the /dsh-reader routes. */
export type ReaderErrorCode = 'internal' | 'workspace-unknown' | 'not-found' | 'is-directory' | 'path-outside-root' | 'unsupported-type';
/** One failure of a library operation. */
export interface ReaderError {
    code: ReaderErrorCode;
    message: string;
}
/** JSON envelope carried by every /dsh-reader operation. */
export type ReaderEnvelope<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: ReaderError;
};
/** One directory or file entry inside the library. */
export interface LibraryEntry {
    /** Entry name (no path). */
    name: string;
    /** Path relative to the library root; '' only for the root itself (unused). */
    path: string;
    /** Whether the entry is a directory (true) or a readable file (false). */
    kind: 'dir' | 'file';
    /** Byte size for files; undefined for directories. */
    size?: number;
    /** mtime in ms for files; undefined for directories. */
    mtimeMs?: number;
}
/** A directory listing plus the canonical library root that produced it. */
export interface LibraryListing {
    /** Canonical absolute library root path. */
    root: string;
    /** True when the library root directory itself does not exist yet. */
    missing: boolean;
    /** Sorted entries of the requested directory. */
    entries: LibraryEntry[];
}
/** A file served through the raw route (pdf bytes or markdown text). */
export interface LibraryFile {
    /** Byte content. */
    data: Uint8Array;
    /** Derived MIME type (application/pdf or text/markdown; charset=utf-8). */
    mime: string;
    /** Byte length. */
    size: number;
    /** Text content for markdown files (undefined while the type is unknown). */
    text?: string;
}
/** The kind of one PDF annotation. */
export type AnnotationKind = 'highlight' | 'underline' | 'comment';
/** A DOM/hex color for a highlight, e.g. '#FFD54F'. */
export type AnnotationColor = string;
/** One in-place PDF annotation read back from the file. */
export interface PdfAnnotationView {
    /** Opaque id, stored as the PDF annotation /NM name. */
    id: string;
    /** 1-based page number. */
    page: number;
    kind: AnnotationKind;
    /** Bounding box in PDF space [x0, y0, x1, y1]. */
    rect: [number, number, number, number];
    /** Highlight/underline quad points (8 numbers, counter-clockwise). */
    quadpoints?: number[];
    /** Comment text (text annotations only). */
    comment?: string;
    /** The selected source text (highlight/underline only). */
    quote?: string;
    /** Highlight/underline color as a hex string; comments carry none. */
    color?: AnnotationColor;
}
/** One resolved auto-outline row: a heading plus its 1-based page and depth. */
export interface AutoOutlineRow {
    /** 1-based page number the heading lives on. */
    page: number;
    /** Heading text. */
    title: string;
    /** Heading depth inferred from numeric prefixes (1 = chapter-ish). */
    level: number;
}
/** A persisted summary write result. */
export interface NotesSaveResult {
    /** Basename of the summary file that was written. */
    file: string;
    /** Epoch ms of the write. */
    savedAt: number;
}
/** One AI assistant action kind for the reader sidebar. */
export type AskMode = 'translate' | 'elaborate' | 'question' | 'summarize' | 'template' | 'define';
/**
 * One selectable "thinking intensity" (reasoning effort) level exposed by a
 * provider/model, e.g. low / medium / high. The id is the opaque stable value
 * the LLM runtime accepts (`GenerateOptions.reasoningEffort`); the name is the
 * human label shown in the selector.
 */
export interface ReaderReasoningEffort {
    /** Opaque stable value forwarded to the LLM runtime (may be empty for "follow default"). */
    id: string;
    /** Human-readable effort label, e.g. "低" / "中" / "高". */
    name: string;
    /** Optional user-facing distinction from otherwise similar efforts. */
    description?: string;
}
/** One selectable provider/model pair for the AI sidebar dropdown. */
export interface ModelOption {
    provider: string;
    /**
     * Human-readable provider label (e.g. "USTC" / "Qoder CN"), mirroring the
     * dsh catalog's provider `name`. Absent when the host does not advertise one.
     */
    providerName?: string;
    id: string;
    /**
     * Human-readable display name, mirroring the dsh catalog's `name` (the
     * field the shell's own model menu renders). Absent when the host does not
     * advertise one — the UI then falls back to the raw id.
     */
    name?: string;
    /**
     * The reasoning-effort menu this model exposes (when the model declares
     * configurable thinking levels). `efforts` is adapter order; `defaultEffort`
     * is the adapter-configured default materialized when the caller omits an
     * effort (absent → fall back to the provider's own default).
     */
    reasoning?: {
        efforts: ReaderReasoningEffort[];
        defaultEffort?: string;
    };
}
/**
 * A preset summarization lens for the AI sidebar. Each key maps to a host-side
 * system prompt (see host/llm.ts); the client only sends the key plus the text
 * scope. Mirrors the dimensions of deep-paper-reader's 8-dimension analysis.
 */
export type ReaderTemplateKey = 'background' | 'motivation' | 'progress' | 'method' | 'experiment' | 'contribution' | 'limitation' | 'insight' | 'survey_background' | 'survey_scope' | 'survey_taxonomy' | 'survey_lineage' | 'survey_comparison' | 'survey_trends' | 'survey_challenges' | 'survey_gap' | 'survey_insight';
/** Which template set a key belongs to (drives the sidebar's type switch). */
export type ReaderTemplateSet = 'paper' | 'survey';
/**
 * How much of the current PDF the incoming AI request should use: the live
 * selection, the current page, a continuous page range, or the whole document.
 */
export type ReaderScope = 'selection' | 'page' | 'range' | 'full';
/**
 * What a region-recognition (OCR) request should extract from a captured
 * screenshot of the PDF: mathematical formulas as LaTeX, general text and
 * tables as Markdown, or a structured table as Markdown + CSV.
 */
export type OcrTask = 'formula' | 'content' | 'table';
/** Vision model requested from the provider by default (accurate, multilingual). */
export declare const DEFAULT_OCR_MODEL = "qwen3.6-chat";
/** The lighter, pure-OCR alternative the UI can offer (text-only output). */
export declare const FAST_OCR_MODEL = "unlimited-ocr";
/** The models the reader offers for region recognition (default first). */
export declare const OCR_MODELS: readonly string[];
/** One search hit of a whole-library content search. */
export interface LibrarySearchHit {
    /** Path relative to the library root. */
    rel: string;
    /** File kind (drives the reader stage). */
    kind: 'pdf' | 'md';
    /** Display name (basename without extension). */
    title: string;
    /** Combined relevance score (0..1+). */
    score: number;
    /** Keyword-relevance component. */
    keywordScore: number;
    /** Bigram vector-similarity component. */
    vectorScore: number;
    /** Whether the AI rerank placed this hit prominently. */
    aiRanked: boolean;
    /** One-line reason given by the AI rerank (when enabled and available). */
    aiNote?: string;
    /** Matching passages: page number + surrounding text. */
    matchedPages: Array<{
        page: number;
        snippet: string;
    }>;
    /** AI-generated content summary (when the AI layer produced one). */
    summary?: string;
}
/** The outcome of one whole-library content search. */
export interface LibrarySearchResult {
    /** The normalized query. */
    query: string;
    /** Files that were indexed (after any incremental rebuild). */
    indexedFiles: number;
    /** Whether the AI rerank influenced the ordering. */
    aiUsed: boolean;
    /** Matched articles, best first. */
    hits: LibrarySearchHit[];
}
/** Config for one “find & download papers” round (mirrors the client panel). */
export interface RecommendConfig {
    /** The user's research need (any language). */
    query: string;
    /** Enabled source ids (arxiv / hf-daily). */
    sources: string[];
    /** arXiv category filters (cs.RO, cs.AI, …). */
    categories: string[];
    /**
     * Only papers published within this many days (0 = any). Applied as a HARD
     * filter on arXiv's side (`submittedDate:[…]` ANDed into the query) while the
     * results stay relevance-sorted, so the window means what it says. If the
     * window yields nothing at all the run retries unbounded instead of dead-ending.
     */
    timeWindowDays: number;
    /** How many ranked candidates to show (user picks what to download). */
    showCount: number;
    /** Translate the need into English arXiv phrases first, if no manual ones. */
    autoTranslate: boolean;
    /** Manual English search phrases; when present they override translation. */
    phrases?: string[];
    /** Comma/line-separated terms the user explicitly does NOT want. */
    exclude?: string[];
    /** Recency vs. established-work bias: 'recent' | 'balanced' | 'classic'. */
    bias?: 'recent' | 'balanced' | 'classic';
    /** Give up supplement rounds once this many survivors are reached (else 轮). */
    supplementTarget?: number;
    /** Max automatic supplement rounds when the first pass under-delivers. */
    maxRounds?: number;
    /**
     * How many candidates the first pass pulls out of the sources — the funnel's
     * mouth. The pool costs no model quota (one arXiv call returns 1000 in ~6s),
     * so a big pool is nearly free and is what makes the later, cheap
     * title-screening stage worth running. Clamped to 100..2000.
     */
    poolSize?: number;
    /**
     * 'precise': seeded from a concrete citation (e.g. one reference). One round,
     * no translation, title used verbatim, and per-candidate notes are richer
     * (background / motivation / method / results), not a one-line reason.
     * Absent or 'search' → the normal multi-source multi-round flow.
     */
    mode?: 'search' | 'precise';
    /**
     * In 'precise' mode: whether to run the exact-title anchor pass (step 1 —
     * locate the cited paper itself). set false for step 3 (find neighbours)
     * so the already-shown target is not re-fetched/duplicated.
     */
    anchor?: boolean;
    /**
     * Use the richer multi-dimension per-candidate notes (背景/动机/方法/结果/
     * 与目标关系) even in 'search' mode — used by the precise "find similar
     * step" so neighbours get the same rich evaluation as the target analysis.
     */
    richReasons?: boolean;
    /**
     * Titles of papers the user has already read in this workspace, used as a
     * targeting signal: they join the recall phrases and are handed to the ranker
     * as reference work. Derived from file names, so they are noisy by nature —
     * capped at `MAX_SEED_TITLES` by the request validator.
     */
    seedTitles?: string[];
    /**
     * Anchor one paper the pool should be built around. When Semantic Scholar is
     * enabled this drives its citation-graph recommendations, which is what makes
     * “find similar” about the paper rather than about its keywords.
     */
    similarTo?: {
        id: string;
        title: string;
    };
}
/** One candidate surfaced by a recommendation round (nothing downloaded). */
export interface RecommenderCandidate {
    id: string;
    source: string;
    title: string;
    authors: string;
    published: string;
    url: string;
    pdfUrl: string;
    /**
     * The model's explanation for this candidate's score: in the normal flow a
     * concrete “what matches / what does not” note against the user's need; in
     * `precise` / rich mode the multi-dimension evaluation paragraph.
     */
    reason: string;
    score: number;
    /** Three-level fit verdict the model must pick (absent on older results). */
    verdict?: 'high' | 'medium' | 'low';
    /**
     * The model's plain-language overview of the paper itself (what problem,
     * which method, what result) so a card is readable without opening the PDF.
     */
    summary?: string;
    /** Trimmed original (English) abstract, for the per-card “原文摘要” expander. */
    abstract?: string;
    /** True when this candidate is the exact paper a 'precise' query anchors on. */
    isTarget?: boolean;
    /**
     * Venue / journal as reported by a source that knows it (Semantic Scholar);
     * '' when unknown. The arXiv feed does not carry one.
     */
    venue?: string;
    /** Citation count as reported by a citation-aware source (Semantic Scholar). */
    citationCount?: number;
    /**
     * Library-relative path of the PDF this candidate already has in the
     * workspace's library ('' / absent = not owned yet), so the card can say
     * “already in the library” instead of offering a duplicate download.
     */
    inLibrary?: string;
}
/** The outcome of one (fetch + rank only) recommendation round. */
export interface RecommendRoundResult {
    query: string;
    /** The English arXiv phrases actually searched (post-translation/edits). */
    phrases: string[];
    /** How many candidates were fetched across all working sources. */
    scanned: number;
    /** How many were cut by the ≤30 relevance gate before being shown. */
    droppedLowScore: number;
    /** Source labels (arXiv / Hugging Face Daily) that failed to fetch. */
    failedSources: string[];
    /**
     * How many candidates the model never produced a usable row for (an empty or
     * mangled batch). They are dropped instead of being shown with an invented
     * score, and the panel surfaces this as a warning. Absent = 0.
     */
    unscored?: number;
    /** How many fetch+rank passes ran (1 = no supplement was needed). */
    rounds: number;
    /**
     * How many candidates the first pass pulled into the funnel's mouth (after
     * de-duping, before any model spend). Absent on older results.
     */
    pooled?: number;
    /**
     * How many of those the title screen kept for the abstract pass (model picks
     * + the local safety net). Absent when the pool was small enough to skip the
     * screen, or on older results.
     */
    titlePicked?: number;
    candidates: RecommenderCandidate[];
}
/** A paper the user picked to download (metadata echoed back to the host). */
export interface RecommendPick {
    id: string;
    source: string;
    title: string;
    authors: string;
    published: string;
    url: string;
    pdfUrl: string;
}
/** The download outcome for one pick. */
export interface RecommendPickResult {
    id: string;
    downloadedPath: string | null;
    skippedReason: string | null;
}
/**
 * Post-download conveniences the user can switch on for a session.
 *
 * Both are best-effort by contract: a failure in either must never turn a file
 * that DID land into a reported download failure.
 */
export interface DownloadAfter {
    /** Mark the saved file as “to read” (the library's backlog queue). */
    backlog?: boolean;
    /** Move it out of `tmp/` into its own folder under `正式/`. */
    promote?: boolean;
}
/** Reading-state of one library entry: unread / reading / finished. */
export type ReaderReadStatus = 'todo' | 'reading' | 'done';
/** Per-file reading progress + favourite flag (persisted across sessions). */
export interface ReaderProgress {
    /** Library path relative to the library root (also the record key). */
    rel: string;
    status: ReaderReadStatus;
    starred: boolean;
    /** Last-read page (1-based; 0 for markdown or never opened). */
    page: number;
    /** In the to-read (backlog) queue? Absent = false (older stores). */
    backlog?: boolean;
    /** Epoch ms of the last write. */
    updatedAt: number;
}
/** What one review-index reconciliation did (see core/review-index). */
export interface ReviewSyncReport {
    /** Index files written, relative to the library root. */
    updated: string[];
    /** Entries added — or adopted: a hand-written row that gained its link. */
    added: string[];
    /** Entries dropped because their item is gone, by key. */
    removed: string[];
    /**
     * Verdicts copied from one half of the file into the other (the 价值总表 cell
     * and the 详评 bullet are two copies of the same one-line conclusion). Absent
     * on hosts that predate the sync.
     */
    synced?: number;
    /** Whether the pass wrote anything. */
    changed: boolean;
}
//# sourceMappingURL=types.d.ts.map