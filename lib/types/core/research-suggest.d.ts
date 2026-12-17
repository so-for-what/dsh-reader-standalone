/**
 * Research-question suggestions: "this paper you just finished answers *which*
 * of my questions?"
 *
 * The problem this solves is behavioural, not technical. Tagging a paper is the
 * step that makes 领域追溯 work at all, and it was a manual chore — which means
 * in practice it does not happen. So the map gets suggested *at the moment the
 * work is fresh* (the user just closed the paper), with one-click confirm.
 *
 * Three design rules, each of them a deliberate restraint:
 *
 * 1. **Never auto-write.** A suggestion is a proposal; the map is the reader's
 *    own research judgement. This is the same rule the AI tagger follows (it may
 *    not invent questions) — here it also may not act unasked.
 * 2. **Never propose a stance that is the reader's job.** Suggestions carry
 *    `borrows` / `background` only; "supports my argument" stays manual.
 * 3. **The suggestion must be able to shut up** (see `shouldSuggest`): two asks
 *    per paper at most, and a rejection streak silences the trigger entirely.
 *    Interruption cost has to stay below the benefit or the feature gets turned
 *    off — and a feature that is off helps nobody.
 *
 * Scoring is lexical by default (`scoreQuestions`): the questions the user writes
 * are dense with the exact domain terms that appear in abstracts ("力触高频"
 * / "动作生成"), so term overlap is both fast and good enough. The model path is
 * reserved for the case where lexical scoring is genuinely undecided.
 *
 * All functions here are pure — the host only reads stores and runs the model,
 * the client only renders.
 * @module dsh-reader/core/research-suggest
 */
import type { ResearchMapFile, ResearchQuestion } from './research-map.ts';
import type { ReadtimeRecord } from './readtime.ts';
/** One proposed question for one paper. */
export interface QuestionSuggestion {
    questionId: string;
    text: string;
    anchorId: string;
    /** 0..1 confidence from the lexical scorer. */
    score: number;
    /** The terms that produced the match, for "why this suggestion" display. */
    matched: string[];
}
/** A suggestion batch for one paper. */
export interface PaperSuggestion {
    rel: string;
    suggestions: QuestionSuggestion[];
    /** How the list was produced. */
    via: 'lexical' | 'model' | 'none';
}
/** Per-paper interruption bookkeeping (persisted, so it survives restarts). */
export interface SuggestionMemory {
    /** Paper rel → how many times we have already asked. */
    asked: Record<string, number>;
    /** Paper rel → the user said "none of these" (stop asking about it). */
    rejected: Record<string, true>;
    /** Consecutive rejections across all papers; enough of them silences the trigger. */
    rejectStreak: number;
}
/** An empty memory. */
export declare function emptySuggestionMemory(): SuggestionMemory;
/** Ask caps: how many times we may raise one paper, and the silence threshold. */
export declare const SUGGEST_MAX_ASKS = 2;
export declare const SUGGEST_REJECT_STREAK_LIMIT = 3;
/**
 * Should the automatic trigger ask about this paper right now?
 *
 * Deliberately narrow: only a paper the reader has not tagged, that is still
 * live (not trashed), that we have not already asked about twice, and only while
 * the user has not rejected three in a row.
 */
export declare function shouldSuggest(rel: string, map: ResearchMapFile, memory: SuggestionMemory): boolean;
/** Record that we asked about one paper (returns the new memory). */
export declare function recordAsk(memory: SuggestionMemory, rel: string): SuggestionMemory;
/** Record a rejection: this paper is done, and the streak grows. */
export declare function recordRejection(memory: SuggestionMemory, rel: string): SuggestionMemory;
/** Record an acceptance: resets the streak (the feature is proving useful). */
export declare function recordAcceptance(memory: SuggestionMemory, rel: string): SuggestionMemory;
/**
 * Crude English stemmer for matching only.
 *
 * Abstracts are written in inflected forms — "sensors", "embodiments",
 * "transfers", "learning" — while the term pairs are stored in their base form.
 * Without folding, a question about 跨传感器迁移 misses a paper that says
 * "across different tactile sensors and embodiments" entirely, which reads as the
 * feature being broken.
 *
 * Deliberately conservative: strips only the plural/participle endings that
 * matter here and leaves short words alone ("analysis" must not become "analysi").
 */
export declare function stemEnglish(token: string): string;
/**
 * Expand one Chinese question into the English terms it would appear as in an
 * abstract. Longest terms are matched first so 世界模型 is not shredded into
 * 世界 + 模型 before it can map to "world model".
 */
export declare function crossLanguageTerms(text: string): string[];
/**
 * Tokenise text for overlap scoring.
 *
 * CJK has no word boundaries, so runs of Han characters are split into
 * **bigrams** — the standard trick that keeps "力触" and "触觉" distinguishable
 * without a segmenter. Latin text is lowercased and split on non-letters.
 */
export declare function tokenize(text: string): string[];
/**
 * Score every question against one paper's text.
 *
 * Two complementary signals, because neither works alone:
 *
 * - **Cross-language terms** (`crossLanguageTerms`): the question is Chinese and
 *   the abstract is English, so this is the only way the two can meet at all.
 *   A question whose domain terms appear in the abstract gets a large boost.
 * - **Lexical overlap** (`tokenize`): catches same-language matches, e.g. when
 *   the reader writes the question with an English acronym (VLA, GelSight) or the
 *   paper's title is echoed in the question.
 *
 * Coverage-weighted rather than raw counting: what matters is **how much of the
 * question's own vocabulary the paper speaks**, not how many tokens happen to
 * collide.
 */
export declare function scoreQuestions(questions: readonly ResearchQuestion[], paperText: string, limit?: number, 
/** The paper's title, when known. Title terms weigh double (see below). */
paperTitle?: string): QuestionSuggestion[];
/**
 * Is the lexical result too close to call?
 *
 * The model path costs quota, so it is reserved for genuine ambiguity: two
 * candidates within a hair of each other, or nothing clearing the floor.
 */
export declare const SUGGEST_MIN_SCORE = 0.12;
export declare const SUGGEST_AMBIGUOUS_MARGIN = 0.08;
export declare function needsModelHelp(scored: readonly QuestionSuggestion[]): boolean;
/** Papers that have reading time but no tag — the suggestion worklist. */
export declare function untaggedReadPapers(map: ResearchMapFile, records: Readonly<Record<string, ReadtimeRecord>>): string[];
/** Parse persisted memory; anything unreadable resets to empty rather than throwing. */
export declare function parseSuggestionMemory(raw: unknown): SuggestionMemory;
//# sourceMappingURL=research-suggest.d.ts.map