/**
 * Research map (领域追溯): the "what did I spend reading time ON" layer.
 *
 * Three-level structure, deliberately NOT a flat tag vocabulary:
 * - **Anchors** (固定 6 个): the stable pillars of the user's research program
 *   (触觉表征 / 触觉世界模型 / VLA 时序对齐 / 接触丰富操作与数据 / 触觉传感
 *   与采集 / 跨模态融合). Anchors never churn, so year-over-year comparisons
 *   stay aligned.
 * - **Questions** (AI 生长): predicate-bearing question strings hung under an
 *   anchor, e.g. "力触高频信号如何对齐到动作生成节奏". A question is valid
 *   only if it implies a next action ("该读什么 / 该补什么") — bare domain
 *   names ("世界模型") are rejected by design.
 * - **Stances**: each paper→question link carries supports / borrows /
 *   background (challenges is manual-only). Time becomes an argument trail.
 *
 * The atomic fact stays the readtime file's per-document per-day milliseconds;
 * this map is only a derivable rel→questions mapping joined at query time.
 * Relabeling / merging / re-tagging never touches historical time data.
 *
 * All functions here are pure — host/client only persist or render.
 * @module dsh-reader/core/research-map
 */
import type { ReadtimeRecord } from './readtime.ts';
/** A paper's stance toward a question. challenges is set manually only. */
export type ResearchStance = 'supports' | 'borrows' | 'background' | 'challenges';
/** Who produced a paper's tags. */
export type TagSource = 'auto' | 'manual';
/** One fixed pillar of the research program. */
export interface ResearchAnchor {
    id: string;
    label: string;
}
/** One research question hung under an anchor. */
export interface ResearchQuestion {
    id: string;
    /** Owning anchor id. */
    anchor: string;
    /** Predicate-bearing question sentence (not a bare domain name). */
    text: string;
    /**
     * The day this question was created ('YYYY-MM-DD').
     *
     * Deliberately NEVER recomputed from reading data: it answers "when did this
     * question enter my research map", which is what the weekly report's "new
     * questions this week" section needs. Deriving it from readtime would silently
     * rewrite history the first time an old paper gets tagged.
     */
    createdAt: string;
}
/** One paper→question link. */
export interface PaperTag {
    /** Question id. */
    q: string;
    stance: ResearchStance;
}
/** Per-paper tagging record. */
export interface PaperResearchTags {
    rel: string;
    tags: PaperTag[];
    taggedBy: TagSource;
    taggedAt: number;
}
/** The persisted per-workspace research-map file. */
export interface ResearchMapFile {
    version: 1;
    anchors: ResearchAnchor[];
    questions: ResearchQuestion[];
    /** rel → tags. */
    papers: Record<string, PaperResearchTags>;
}
/** The six seed anchors (user-adjustable later from the panel). */
export declare const SEED_ANCHORS: ResearchAnchor[];
/** Create an empty map pre-seeded with the fixed anchors. */
export declare function emptyResearchMap(): ResearchMapFile;
/** Mint a short unique question id not already used in the map. */
export declare function mintQuestionId(map: ResearchMapFile): string;
/** Validate a question sentence: must imply an action, not be a bare noun. */
/**
 * Does this read as an actionable research question rather than a bare domain
 * name?
 *
 * The whole point of the question layer is that each entry implies a next action
 * ("该读什么 / 该补什么"), so "灵巧操作" must be refused while "GelSight 的标定误差
 * 有多大" must pass. Two independent accept paths, because a single hard-coded
 * vocabulary is brittle in both directions:
 *
 * 1. **Interrogative or relational structure** — a question word (如何 / 能否 /
 *    多少 / 多大 / 哪些 …), a comparison ("A 与 B 的关系"), or a causal/qualifying
 *    frame (差距来源 / 如何对齐 / 是否替代).
 * 2. **Predicate-bearing clause** — long enough AND contains a verb-ish marker,
 *    so a descriptive phrase like "触觉数据稀缺下的自监督方案" still counts even
 *    without a question word.
 *
 * Refusing a legitimate question is worse than accepting a sloppy one: the UI
 * tells the user why, and they can rephrase — but a silently rejected good idea
 * just disappears.
 */
export declare function isActionableQuestion(text: string): boolean;
/**
 * Add (or find by exact text) a question under an anchor. Idempotent by text:
 * re-adding the same sentence returns the existing question.
 */
export declare function addQuestion(map: ResearchMapFile, anchor: string, text: string, day: string, nowMs: number): ResearchQuestion | null;
/** Link one paper to one question; re-linking updates the stance. */
export declare function tagPaper(map: ResearchMapFile, rel: string, questionId: string, stance: ResearchStance, source: TagSource, nowMs: number): PaperResearchTags | null;
/** Remove one paper→question link. */
export declare function untagPaper(map: ResearchMapFile, rel: string, questionId: string): void;
/**
 * Merge question `fromId` into `toId`: every paper linked to from is relinked
 * to to (stance of to wins on collision), then from is removed.
 */
export declare function mergeQuestions(map: ResearchMapFile, fromId: string, toId: string): boolean;
/** One question's aggregated footprint over the readtime data. */
export interface QuestionAggregate {
    questionId: string;
    anchorId: string;
    text: string;
    totalMs: number;
    paperCount: number;
    supportsCount: number;
    /** Last calendar day any linked paper had reading time ('' if none). */
    lastActiveDay: string;
    /** Days since lastActiveDay (Infinity when never read). */
    idleDays: number;
}
/** One anchor row of the timeline: per-week ms plus its questions. */
export interface AnchorTimelineRow {
    anchor: ResearchAnchor;
    /** Per-bucket ms, aligned with the labels array. */
    buckets: number[];
    totalMs: number;
}
/** The timeline: week bucket labels + one row per anchor. */
export interface QuestionTimeline {
    /** Week-start day labels ('MM-DD'), oldest first. */
    labels: string[];
    rows: AnchorTimelineRow[];
}
/** A question counts as active if read within this window. */
export declare const QUESTION_IDLE_DAYS = 21;
/**
 * Is this rel a live library document?
 *
 * `.trash/` entries keep their readtime history (deliberately — restoring a file
 * should restore its hours), but they must never appear in the research map: a
 * deleted paper is not something you are still working on, and offering it to the
 * AI tagger would burn quota on a file the user threw away.
 */
export declare function isLiveDocument(rel: string): boolean;
/** The rels the research map should consider: live docs with reading time. */
export declare function readDocumentRels(records: Readonly<Record<string, ReadtimeRecord>>): string[];
/**
 * Aggregate every question over the readtime records. A paper linked to
 * several questions contributes its full time to each (the questions are not
 * zero-sum: one paper can serve several arguments).
 */
export declare function aggregateQuestions(map: ResearchMapFile, records: Readonly<Record<string, ReadtimeRecord>>, nowMs: number): QuestionAggregate[];
/**
 * Build the per-anchor weekly timeline over the last `weeks` weeks. Paper time
 * is attributed to an anchor through each of its question links (a paper under
 * two anchors counts in both rows — the timeline answers "how much attention
 * did each pillar get", not a zero-sum budget).
 */
export declare function questionTimeline(map: ResearchMapFile, records: Readonly<Record<string, ReadtimeRecord>>, nowMs: number, weeks?: number): QuestionTimeline;
/** One anchor's month-over-month shift. */
export interface MigrationRow {
    anchor: ResearchAnchor;
    recentMs: number;
    previousMs: number;
    deltaMs: number;
}
/**
 * Month-over-month attention shift per anchor: last `days` vs the `days`
 * before that. The answer to "最近冷落了哪个方向".
 */
export declare function migrationTable(map: ResearchMapFile, records: Readonly<Record<string, ReadtimeRecord>>, nowMs: number, days?: number): MigrationRow[];
/** Papers linked to one question, most-read first. */
export declare function questionPapers(map: ResearchMapFile, records: Readonly<Record<string, ReadtimeRecord>>, questionId: string): Array<{
    rel: string;
    stance: ResearchStance;
    totalMs: number;
}>;
/** Parse a persisted map file; returns null when the shape is unrecoverable. */
export declare function parseResearchMapFile(raw: unknown): ResearchMapFile | null;
//# sourceMappingURL=research-map.d.ts.map