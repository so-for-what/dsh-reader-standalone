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
import { type PaperSuggestion, type SuggestionMemory } from '../core/research-suggest.ts';
import type { LlmService } from './llm.ts';
import type { ReadtimeService } from './readtime.ts';
import type { ResearchMapService } from './research-map.ts';
import type { TextService } from './text.ts';
/** Collaborators a suggestion needs. */
export interface SuggestionDeps {
    llm: LlmService;
    text: TextService;
    readtime: ReadtimeService;
    researchMap: ResearchMapService;
}
/**
 * Suggestion service: memory persistence + the two scoring paths.
 */
export declare class ResearchSuggestService {
    private readonly deps;
    private readonly storageDir;
    /**
     * @param deps - model, text, readtime and map collaborators.
     * @param storageDir - where the interruption memory lives.
     */
    constructor(deps: SuggestionDeps, storageDir?: string);
    private memoryPath;
    /** Load one workspace's interruption memory. */
    memory(cwd: string): Promise<SuggestionMemory>;
    private saveMemory;
    /**
     * Should the automatic trigger ask about this paper, and if so what?
     *
     * Returns null when it must stay quiet (already tagged, already asked twice,
     * rejected, or the user has been dismissing suggestions in a row).
     */
    suggestFor(cwd: string, rel: string, options?: {
        provider?: string;
        model?: string;
        signal?: AbortSignal;
        attempt?: boolean;
    }): Promise<PaperSuggestion | null>;
    /** Batch suggestions for the worklist (map panel / reader toolbar). */
    suggestMany(cwd: string, rels: readonly string[], options?: {
        provider?: string;
        model?: string;
        signal?: AbortSignal;
    }): Promise<PaperSuggestion[]>;
    /** The worklist: read-but-untagged papers worth asking about. */
    worklist(cwd: string): Promise<string[]>;
    /** Record the reader's verdict on a suggestion (memory + streak bookkeeping). */
    record(cwd: string, rel: string, accepted: boolean): Promise<SuggestionMemory>;
    /** Score one paper: lexical first, model only when genuinely undecided. */
    private compute;
    /** Read the head of a paper (title + abstract live on page 1-2). */
    private readHead;
}
//# sourceMappingURL=research-suggest.d.ts.map