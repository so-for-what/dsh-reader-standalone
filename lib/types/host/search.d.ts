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
import type { LibrarySearchResult } from '../core/types.ts';
import type { LlmService } from './llm.ts';
import type { WorkspaceGate } from './gate.ts';
/** Progress frames pushed to the client while a search prepares the index. */
export type IndexProgress = {
    stage: 'scan';
    done: number;
    total: number;
    message: string;
} | {
    stage: 'extract';
    done: number;
    total: number;
    message: string;
} | {
    stage: 'ai';
    done: number;
    total: number;
    message: string;
};
/**
 * Split a page of text into tokens: each CJK character is its own token,
 * every latin/digit run becomes one lowercase word.
 */
export declare function tokenizeText(text: string): string[];
/** Count token occurrences. */
export declare function countTokens(tokens: readonly string[]): Record<string, number>;
/** Sum of a frequency map. */
export declare function tokenTotal(tokens: Record<string, number>): number;
/** Cosine similarity of two sqrt-frequency vectors (needs only count maps). */
export declare function cosineOf(a: Record<string, number>, aTotal: number, b: Record<string, number>, bTotal: number): number;
/** Keyword relevance: the share of distinct query tokens present in the doc. */
export declare function keywordScore(queryTokens: readonly string[], docTokens: Record<string, number>): number;
/** Combine keyword + vector scores into one ranking score. */
export declare function combineScore(keyword: number, vector: number): number;
/** Find up to `max` query-relevant passages across the page texts. */
export declare function matchedPassages(pages: ReadonlyArray<{
    page: number;
    text: string;
}>, queryTokens: readonly string[], max?: number): Array<{
    page: number;
    snippet: string;
}>;
/** Basename of a rel path without its extension (the search display name). */
export declare function titleOf(rel: string): string;
/** Search request options shared by the client wire and the service. */
export interface LibrarySearchOptions {
    query: string;
    /** Enable the AI summary + rerank layer (default true). */
    useAi: boolean;
    provider: string;
    model: string;
    signal?: AbortSignal;
    onProgress?: (frame: IndexProgress) => void;
}
/**
 * Whole-library search with a persistent, incrementally updated index.
 */
export declare class SearchService {
    private readonly gate;
    private readonly llm;
    private readonly storageDir;
    /**
     * @param gate - the root gate every call is checked against.
     * @param llm - the model service for the optional AI search layer.
     * @param storageDir - directory holding the per-root index caches.
     */
    constructor(gate: WorkspaceGate, llm: LlmService, storageDir?: string);
    /** Recursively list readable files (pdf/md) under a library root. */
    private walkLibrary;
    /** Extract page text of one article (pdf → pdf.js, md → raw read). */
    private extractEntry;
    /** Build one index entry from extracted page texts. */
    private makeEntry;
    /** Stable hash of a workspace cwd → index file name. */
    private indexPath;
    /** Load the persisted index for a workspace (null when missing/obsolete). */
    private loadIndex;
    /** Persist the index (atomic rename). */
    private saveIndex;
    /** Ensure the index exists and is current for one workspace. */
    private ensureIndex;
    /** Ask the model for a short retrieval summary of one article's text. */
    private summarize;
    /** Ask the model to pick and order the most relevant candidates. */
    private rerank;
    /** Extract and validate the JSON array from a model reply (fence-tolerant). */
    private parseRerankRaw;
    /** Run one whole-library content search. */
    search(cwd: string, options: LibrarySearchOptions): Promise<LibrarySearchResult>;
}
//# sourceMappingURL=search.d.ts.map