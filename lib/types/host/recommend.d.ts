/**
 * Article recommender for the reader: turn a research need into a ranked list
 * of candidate papers (with a reason each), then let the user pick what gets
 * downloaded into `library/tmp/`. Sources are pluggable adapters (arXiv +
 * Hugging Face Daily Papers today); a configurable query (sources, arXiv
 * categories, time window, candidate count) drives the fetch, a prompt-based
 * ranker scores and orders the candidates against the user's stated focus,
 * and the downloaded files follow the paper-inbox naming convention
 * (`<short-title>-<id>.pdf`).
 *
 * Downloading is a separate, explicit step — nothing lands in tmp/ unless the
 * user picks it. "Give me another batch": every surfaced paper id is recorded
 * in a per-workspace recall store and excluded on the next run, so batches
 * never repeat until the recall is reset.
 *
 * The ranking uses the DSH-configured chat model (LlmService) — a couple of
 * calls per request (query translation + scoring), consuming real quota.
 * Downloads are plain HTTPS fetches to arXiv. All writes stay inside the
 * gated `library/tmp/` directory.
 * @module dsh-reader/host/recommend
 */
import type { RecommendConfig, RecommenderCandidate, RecommendPick, RecommendPickResult, RecommendRoundResult, ReaderTemplateKey } from '../core/types.ts';
import { type LlmService } from './llm.ts';
import { type WorkspaceGate } from './gate.ts';
/** One candidate paper fetched from a source. */
export interface PaperRecord {
    id: string;
    source: 'arxiv' | 'hf-daily' | 'semantic-scholar';
    title: string;
    authors: string;
    published: string;
    abstract: string;
    absUrl: string;
    pdfUrl: string;
    /** True for the exact paper a 'precise' query is anchored on. */
    isTarget?: boolean;
    /** Venue as reported by a citation-aware source (Semantic Scholar). */
    venue?: string;
    /** Citation count as reported by a citation-aware source. */
    citationCount?: number;
}
/**
 * How tightly one arXiv query is constrained — the "coarse to fine" ladder.
 *
 * `loose` keeps the historical shape (the verbatim phrase OR its high-signal
 * words) and only works because it is now *relevance-sorted*: measured on the
 * live API, a `tactile representation learning` need matches 71358 papers and
 * date-sorting that pool returns Gaussian-Splatting and sentiment-analysis
 * papers. `medium` ANDs the phrase's signal words inside title/abstract, which
 * drops the same need to 238 hits that are all on topic. `strict` requires the
 * verbatim phrase in title/abstract (19 hits for the same need).
 *
 * Each level is *additive*, never a replacement: the levels return largely
 * disjoint papers (measured: loose 25 on-target, medium adds 18, strict adds
 * 4), so the round loop walks them in order instead of widening the net.
 */
export type RecallLevel = 'loose' | 'medium' | 'strict';
/** The ladder, coarse → fine. */
export declare const RECALL_LADDER: readonly RecallLevel[];
/** arXiv `sortBy` values the recommender uses. */
export type ArxivSort = 'relevance' | 'submittedDate';
/** Configurable query options handed to a source. */
export interface SourceQuery {
    phrases: string[];
    categories: string[];
    timeWindowDays: number;
    maxCandidates: number;
    /** Which rung of the coarse→fine ladder this query sits on (default loose). */
    level?: RecallLevel;
    /** arXiv sort order (default relevance — see `RECALL_LADDER`). */
    sortBy?: ArxivSort;
    /**
     * In 'precise' mode: an exact title to fetch verbatim first (no keyword OR),
     * marked isTarget when found. Keeps the anchor paper in the pool even when
     * the keyword-OR recall drifts to broad neighbours.
     */
    preciseTitle?: string;
    /**
     * AND a survey/review title filter into EVERY topic query. Set by the
     * recommender when the need asks for a survey: each phrase is fetched as its
     * own query, so without this flag the topic queries would still come back
     * with ten thousand unconstrained hits.
     */
    typeFilter?: boolean;
}
/** A pluggable paper source. */
export interface PaperSource {
    id: 'arxiv' | 'hf-daily' | 'semantic-scholar';
    label: string;
    fetchCandidates(query: SourceQuery, signal?: AbortSignal): Promise<PaperRecord[]>;
}
/**
 * Which title terms deserve a safety net: the ones only a small slice of THIS
 * pool carries.
 *
 * Two sources, because a whole sub-topic can be lost either way:
 * - the **query's own signal words** — a word in most titles ("world" for a
 *   world-model need) identifies nothing, but one in a few does;
 * - the **pool's distinctive tokens** — a sub-topic worded differently from the
 *   query (a coined system name, an alternative phrasing) is exactly what a
 *   skimming title screen drops, and it is invisible to the first rule.
 *
 * The net then keeps one representative of each, so no sub-topic can vanish
 * silently.
 */
export declare function rareTitleTerms(candidates: readonly PaperRecord[], extraWords?: readonly string[], share?: number): Set<string>;
/** Extract `{"i":…}`-style index arrays a title-screen reply may use. */
export declare function parseTitlePicks(raw: string, count: number): number[];
/** Split an Atom XML response into entry chunks. */
export declare function splitAtomEntries(xml: string): string[];
/** Extract one field from an Atom entry (first match, XML-unescaped). */
export declare function atomField(entry: string, tag: string): string;
/**
 * Every author of one Atom entry, comma-separated.
 *
 * arXiv emits one `<author><name>…</name></author>` per author, so the generic
 * `atomField` (non-global regex) returned only the FIRST — the card and the
 * scorer both treat the field as a list, and `bias: 'classic'` leans on it.
 */
export declare function atomAuthors(entry: string): string;
/**
 * arXiv's own `submittedDate:[…]` range clause, or '' when unbounded.
 *
 * This is what makes the panel's "time window" mean what it says. The window
 * used to be applied *client-side*, after fetching a date-sorted batch — and
 * only on the extra recency pass, so the 1000-paper main pool ignored it
 * entirely. Measured, pushing the range into the query AND-keeps the relevance
 * sort working: for a `visuotactile world model` need in cs.RO the pool goes
 * 17077 → **1492** for a 90-day window while the top hits are unchanged
 * (Compact Visuotactile World Models / TACO / FeelWorld), whereas date-sorting
 * the same windowed query returns pure noise. So: hard filter on the server,
 * relevance order on the client.
 */
export declare function arxivDateRange(days: number, now?: number): string;
/**
 * Fetch arXiv candidates for one set of phrases at one rung of the ladder.
 *
 * Each phrase is queried as its own sub-topic (separate arXiv call) so a
 * multi-class need — "force arrays + GelSight + e-skin + magnetic" — gets quota
 * per category instead of one big combined query drowning the rarer ones;
 * results are merged and de-duped. `query.level` / `query.sortBy` are carried
 * into every sub-query, so one call == one rung of the coarse→fine ladder.
 */
export declare function fetchArxivCandidates(query: SourceQuery, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<PaperRecord[]>;
/** Split a phrase into lowercase topic words, dropping stopwords. */
export declare function coarsePhraseWords(phrase: string): string[];
/**
 * High-signal words of a phrase for the arXiv keyword-OR recall boost.
 * Stopwords and generic domain words are dropped; short tokens are skipped.
 */
export declare function arxivPhraseWords(phrase: string): string[];
/** Whether a phrase reads as a whole paper title instead of a topic phrase. */
export declare function isTitleLikePhrase(phrase: string): boolean;
/**
 * One phrase's group expression at a given rung of the ladder.
 *
 * - `loose` — the historical `(all:"phrase" OR all:w1 OR …)`. Kept as the
 *   recall net, but ONLY ever issued relevance-sorted: date-sorting this pool
 *   is what returned Gaussian-Splatting papers for a tactile need.
 * - `medium` — the signal words ARE the query, ANDed inside title/abstract.
 *   `representation` stops being a noise amplifier once `tactile` must also be
 *   present. A title-like phrase cannot be ANDed (see `TITLE_PHRASE_WORDS`), so
 *   it degrades to the loose shape restricted to ti/abs.
 * - `strict` — the verbatim phrase in title/abstract, i.e. papers that name
 *   the topic itself.
 */
export declare function arxivPhraseGroup(phrase: string, level?: RecallLevel): string;
/**
 * Whether one search phrase names a publication type ("survey" / "综述") rather
 * than a topic. Trailing filler ("survey paper") is ignored.
 */
export declare function isPublicationTypePhrase(phrase: string): boolean;
/** Whether the phrase list asks for survey-like literature. */
export declare function wantsPublicationType(phrases: readonly string[]): boolean;
/**
 * Verbatim exact-phrase arXiv query (no keyword OR, no categories) — used by
 * the 'precise' mode to anchor on the exact cited title without letting broad
 * keyword recall drown it out. Each phrase becomes `all:"phrase"` OR'd.
 */
export declare function buildArxivExactSearch(phrases: readonly string[]): string;
/**
 * Build an arXiv search query string from phrases + categories + ladder rung.
 *
 * Topic phrases are alternatives (OR within the group): a paper matching any
 * one may be a candidate. HOW that group is written depends on `level` — see
 * `arxivPhraseGroup`; the ladder is what fixes the "not on topic" complaint.
 *
 * A phrase that names a publication TYPE is pulled out of that OR and ANDed in
 * as a title filter instead (`(ti:survey OR ti:review OR …)`), which is what
 * makes "力触仿真的综述" return reviews rather than a firehose.
 *
 * Categories are OR'd so selecting several never narrows the intersection to
 * zero. Groups join with AND. A type-only phrase list (no topic) still works:
 * it yields surveys within the selected categories.
 */
export declare function buildArxivSearch(phrases: readonly string[], categories: readonly string[], typeFilter?: boolean, level?: RecallLevel): string;
/**
 * Cheap, zero-cost relevance gate for sources that fetch a *stream* (HF Daily
 * is the recent top-papers feed — not queryable server-side).
 *
 * A paper is kept when its title + abstract carry **at least two different topic
 * words**, or one of the phrases verbatim. The old rule was "any single word",
 * which let almost the whole feed through: for a `tactile representation
 * learning` need, 29 of 50 daily papers passed — via `learning`, a word that says
 * nothing about the topic (measured: *Learning to Discover Interesting
 * Mathematics*). The bar falls back to one word only when nothing reaches two, so
 * a thin day still reaches the ranker instead of dead-ending on an empty pool.
 */
export declare function coarseFilterPapers(records: readonly PaperRecord[], phrases: readonly string[]): PaperRecord[];
/** Fetch candidates from the Hugging Face Daily Papers endpoint. */
export declare function fetchHfDailyCandidates(query: SourceQuery, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<PaperRecord[]>;
/** Build the tmp filename per the paper-inbox convention (short title-id). */
export declare function paperFileName(title: string, id: string): string;
/**
 * Does this buffer end like a complete PDF?
 *
 * Three papers in `library/tmp/` were once written out truncated (32%, 68% and
 * 94% of their real size) and every open of them failed with "Invalid PDF
 * structure". A PDF's cross-reference table and trailer live at the *end* of
 * the file, so a download that stopped early is missing `%%EOF` entirely while
 * still starting with `%PDF-` — which is why the existing header check let it
 * through. Checking the tail is the cheap test that actually catches it
 * (conforming PDFs keep `%%EOF` within the last 1 KB; the window is generous).
 *
 * @param bytes - the downloaded payload.
 */
export declare function looksLikeCompletePdf(bytes: Uint8Array): boolean;
/** Whether a pick's `pdfUrl` is a plain HTTPS URL on an allowed host. */
export declare function isAllowedPdfUrl(raw: string): boolean;
/**
 * Timeout for a transfer of `declared` bytes (0 = unknown).
 * @param declared - expected body size from `content-length`, or 0.
 */
export declare function downloadTimeoutMs(declared: number): number;
/** Progress frames pushed to the client (fine-grained so the wait reads as
 *  a real pipeline, not a black box). */
export type RecommendProgress = {
    stage: 'translate';
    message: string;
} | {
    stage: 'fetch';
    message: string;
    round: number;
} | {
    stage: 'screen';
    message: string;
    round: number;
    completed: number;
} | {
    stage: 'rank';
    message: string;
    round: number;
    completed: number;
} | {
    stage: 'supplement';
    message: string;
    round: number;
} | {
    stage: 'finalize';
    message: string;
};
/** A ranked candidate (paper record + score + reason). */
export interface RankedRecord extends PaperRecord {
    score: number;
    reason: string;
    /** Three-level fit verdict (`high` / `medium` / `low`). */
    verdict?: 'high' | 'medium' | 'low';
    /** Plain-language Chinese overview of the paper itself. */
    summary?: string;
    /**
     * True when the model produced no usable row for this candidate (an empty or
     * mangled batch). Such a record carries score 0 and must never be presented
     * as a recommendation.
     */
    unscored?: boolean;
}
/** One parsed scoring row for a single candidate. */
export interface RankRow {
    i: number;
    score: number;
    reason: string;
    verdict?: 'high' | 'medium' | 'low';
    /** Absent when the model did not provide an overview (kept out of the object). */
    summary?: string;
}
/**
 * Escape raw control characters that appear INSIDE JSON string literals.
 *
 * JSON forbids a literal newline/tab in a string, but a model writing a long
 * Chinese overview or a multi-line fit note emits them anyway — and one such
 * character makes the whole array (and every object in it) unparseable. The
 * scanner only rewrites characters while inside a string, so the structure
 * outside strings is untouched.
 */
export declare function sanitizeJsonLiterals(raw: string): string;
/**
 * Explain an empty result by its REAL cause.
 *
 * A single message ("模型没有返回任何可用评分") used to be thrown for every empty
 * outcome — including a pool of zero, where no model call ever happened. Users
 * read it as a model failure and pressed 重新生成 forever, which cannot possibly
 * help. The cause decides the fix, so the cause is what the message names.
 */
export declare function describeEmptyRound(input: {
    /** Candidates the first pass pulled out of the sources. */
    pooled: number;
    /**
     * What the sources returned BEFORE the seen-list filter. `fetched > 0` with
     * `pooled === 0` means the run had candidates and threw them all away because
     * the user has already seen them — a very different fix (reset the recall)
     * from “nothing matched”.
     */
    fetched: number;
    /** Candidates that reached the paid abstract-ranking pass. */
    enteredRank: number;
    /** Candidates the model produced no parseable row for. */
    unscored: number;
    phrases: readonly string[];
    windowDays: number;
    failedSources: readonly string[];
}): string;
/**
 * Pluggable article recommender. `recommend()` only fetches + ranks (the user
 * picks what to download); `downloadPicks()` saves chosen papers into tmp/.
 */
export declare class RecommendService {
    private readonly gate;
    private readonly llm;
    private readonly storageDir?;
    private readonly sources;
    constructor(gate: WorkspaceGate, llm: LlmService, storageDir?: string | undefined);
    /** Directory the per-workspace recall records live in (test-injectable). */
    private recallDir;
    /** Per-workspace recall path (<storageDir>/recommend/<hash>.json). */
    private recallPath;
    private loadRecall;
    /**
     * Per-workspace recall generation, bumped by `resetRecall`.
     *
     * A run reads the seen-list once, at its start; without a generation a reset
     * performed *while that run is still going* would be undone when the run
     * merged its (now stale) snapshot back into the file.
     */
    private readonly recallGeneration;
    private recallGen;
    /** Overwrite the recall file, capped (no merge) — used by a reset. */
    private writeRecall;
    /**
     * Persist one run's seen-list.
     *
     * Two runs for the same workspace are a supported (and visible) mode, and each
     * holds the snapshot it read at its own start — so a plain overwrite let the
     * later writer erase every id the earlier one had just added, making “another
     * batch” re-surface papers the user had already been shown. The fix is to merge
     * with what is on disk, EXCEPT when a reset happened after this run started:
     * then the run's snapshot is obsolete and the reset must win.
     */
    private saveRecall;
    /** Clear the per-workspace recall so previously seen papers can reappear. */
    resetRecall(cwd: string): Promise<void>;
    /**
     * Pull English search phrases out of a translation reply.
     *
     * Some models ignore the instruction and chat back in Chinese
     * ("我理解你的需求…") instead of translating. Feeding that prose to arXiv as a
     * search phrase yields zero hits, so only keep segments that actually look
     * like English search phrases: ASCII-only, no sentence punctuation.
     */
    private static extractEnglishPhrases;
    /**
     * Last-resort English phrases for a Chinese need, used when the selected
     * model will not translate. Not a translator — just a term map for the
     * vocabulary this reader is actually used for, so a "找文章" run still
     * returns something instead of hard-failing on a chatty model.
     */
    private static fallbackPhrases;
    /** Translate the user's need into precise English arXiv phrases. */
    private translateQuery;
    /**
     * Step 2 of the funnel: let the model read **titles only** and throw away
     * what is plainly off-topic.
     *
     * Measured on a live 500-candidate pool: 5 batches of 100 read cost
     * ~15k prompt tokens and ~700 completion tokens total, and the picks were
     * overwhelmingly on target (`Compact Visuotactile World Models`, `FeelWorld`,
     * `ViTacWorld`, `TacForeSight`, …) — roughly 10x cheaper per candidate than
     * reading abstracts.
     *
     * The model is asked to rank within its batch and to keep at most
     * `perBatch` entries, which bounds the total deterministically. A local
     * safety net (`rareTitleWords`) then re-adds up to `netQuota` candidates
     * whose titles carry a pool-rare term, because the screen does miss papers
     * with unusual wording.
     *
     * Returns the survivors in pool (relevance) order — model picks first, then
     * the net — so the caller can truncate to its own budget without losing the
     * model's judgement.
     */
    private screenTitles;
    /**
     * Score + order candidates with a reason (returns all, model-scored), in
     * chunks so the model's attention is not diluted across a long list.
     *
     * A single call over 40+ candidates makes the model skim the tail and hand
     * out sloppy scores (the "0-scored irrelevant" tail noise). Splitting into
     * ≤CHUNK_SIZE batches, each scored by its own call with the same rubric and
     * a stable 0-100 scale, keeps every item squarely in the model's window —
     * batch scores are directly mergeable for the final ordering.
     */
    private rank;
    /** Score one chunk of ≤RANK_CHUNK candidates against the need, in one call. */
    private scoreChunk;
    /**
     * Extract + validate scores from a rank reply.
     *
     * Models routinely ignore the "emit a JSON array" instruction and answer with
     * one bare JSON object per line (`{"i":0,...}\n{"i":1,...}`) — or a single
     * object when they only feel like scoring the best candidate. A strict
     * array-only parser returns [] for all of those shapes, which silently
     * discards every real score (the "no candidates" bug). So: try the array
     * first, then fall back to scanning individual brace-balanced objects.
     */
    private parseRank;
    /**
     * Apply the agreed quality gate: keep only candidates scored strictly above
     * the threshold (the reader's evaluation standard: ≤30 is dropped; precise
     * mode is stricter at ≤50 so broad "touches the topic" filler does not
     * crowd out the anchor paper). Returns kept + how many were filtered, so the
     * UI can say why the list is short instead of showing off-topic 0-score
     * noise.
     */
    private applyScoreFilter;
    /** How deep the “already in the library” scan descends from library/. */
    private static readonly LIBRARY_SCAN_DEPTH;
    /**
     * The PDFs already in this workspace's library, as name fingerprints.
     *
     * Best-effort and shallow: the badge is a convenience, so an unreadable
     * subdirectory (or a huge archive tree) must never slow a search down or fail
     * it. Dot-directories — including the library's own `.trash` — are skipped.
     */
    private libraryPapers;
    /** Download one picked paper into library/tmp/ (skip if already present). */
    private downloadPick;
    /** Fetch + rank candidates (no downloads). Marks surfaced ids as seen. */
    recommend(cwd: string, config: RecommendConfig, options: {
        provider: string;
        model: string;
        /** Thinking intensity for the translate + scoring calls (opaque id). */
        reasoningEffort?: string;
        signal?: AbortSignal;
        onProgress?: (frame: RecommendProgress) => void;
    }): Promise<RecommendRoundResult>;
    /**
     * Download ONE paper into `library/tmp/`.
     *
     * Public because each pick is now its own unit of work: the background
     * download job runs several picks concurrently and reports each outcome the
     * moment it lands, instead of making the user wait for a whole batch.
     */
    downloadOne(cwd: string, pick: RecommendPick, signal?: AbortSignal): Promise<RecommendPickResult>;
    /** Download exactly the papers the user picked (sequential; the legacy route). */
    downloadPicks(cwd: string, picks: readonly RecommendPick[]): Promise<RecommendPickResult[]>;
    /**
     * Locate the exact paper a precise citation anchors on. Cheap and synchronous-
     * first: a single verbatim arXiv title query, NO LLM spend. Returns a
     * candidate-shaped record (isTarget, plus abstract for the analysis step) or
     * null when arXiv has nothing matching.
     */
    locate(cwd: string, title: string): Promise<(RecommenderCandidate & {
        abstract: string;
    }) | null>;
    /**
     * Analyze the located target paper in the reader's template dimensions
     * (背景 / 动机 / 进展 / 原理方法 / 实验 / 贡献 / 局限 / 启发). Runs on the arXiv
     * abstract — a fast first read, not full-text. Optionally narrow to one
     * template dimension via `template` (default: the full dimension set).
     */
    analyze(target: {
        title: string;
        abstract: string;
        published?: string;
    }, opts: {
        provider: string;
        model: string;
        template?: ReaderTemplateKey;
        signal?: AbortSignal;
        reasoningEffort?: string;
    }): Promise<{
        text: string;
        template?: ReaderTemplateKey;
    }>;
}
//# sourceMappingURL=recommend.d.ts.map