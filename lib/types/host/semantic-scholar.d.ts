/**
 * Semantic Scholar as a third paper source.
 *
 * Why a third source at all: arXiv is a *distribution* index (everything, sorted
 * by its own relevance) while S2 is a *citation-aware* one — it knows venues and
 * citation counts, and its relevance search is widely considered the best of the
 * free options. It is also the only source here that can answer “papers like this
 * one” for a specific paper, which is what the reader's “find similar” wants.
 *
 * Two constraints shape this adapter:
 *
 * - **The key is optional.** With `S2_API_KEY` set the requests carry an
 *   `x-api-key` header and get a much larger quota; without it they go to the
 *   public pool, which throttles hard (429 was observed within a handful of
 *   calls). Either way the calls are serialized onto a ≥1.1s grid and retried.
 * - **Ids must line up with arXiv's.** When S2 knows the arXiv id we use IT as the
 *   candidate id, so the funnel's de-duplication, the “already in the library”
 *   match and the per-candidate download state all see one paper once. Only papers
 *   with no arXiv id get an `s2:`-prefixed id.
 *
 * Type-only import of the recommender's records keeps this module free of a
 * runtime cycle: `recommend.ts` imports this file's function, and this file
 * imports nothing back at runtime.
 * @module dsh-reader/host/semantic-scholar
 */
import type { PaperRecord, SourceQuery } from './recommend.ts';
/**
 * Headers for one request. No key is a valid configuration — the public pool
 * answers, just slowly — so this never throws.
 */
export declare function semanticScholarHeaders(apiKey: string): Record<string, string>;
/** Where the API key comes from (empty = public pool). */
export declare function semanticScholarApiKey(env?: NodeJS.ProcessEnv): string;
/**
 * Map one S2 paper record onto the recommender's shape; null when it carries no
 * usable identity (S2 sometimes returns stubs without a title or any id).
 */
export declare function mapSemanticScholarPaper(raw: unknown): PaperRecord | null;
/** S2's `year` range clause for a time window ('' when unbounded). */
export declare function semanticScholarYearRange(days: number, now?: number): string;
/**
 * Fetch S2 candidates for one query.
 *
 * Each topic phrase is its own relevance query (the same sub-topic-per-call shape
 * the arXiv source uses, so a multi-class need keeps quota per category); a
 * `preciseTitle` is looked up first and flagged `isTarget`.
 */
export declare function fetchSemanticScholarCandidates(query: SourceQuery, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<PaperRecord[]>;
/**
 * Papers S2 considers similar to one it can identify.
 *
 * This is the source's distinctive trick and the reason “find similar” quality
 * jumps when it is enabled: the candidate pool is built from the citation graph
 * rather than from keyword overlap.
 */
export declare function fetchSemanticScholarSimilar(paper: {
    id: string;
    title: string;
}, limit: number, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<PaperRecord[]>;
//# sourceMappingURL=semantic-scholar.d.ts.map