/**
 * Compare view pure helpers: the compare set is a small list of PDF rel paths
 * (2..4) the user picked to read side by side; the dimension table holds one
 * free-text cell per paper per dimension. Two dimension sets mirror the AI
 * template sets: the research-paper set (方法 / 实验 / 贡献 / 局限) and the
 * survey set (覆盖范围 / 分类体系 / 谱系比较 / 开放问题 — survey_* template
 * keys the AI fill reuses). Everything here is a pure function so the compare
 * UI logic is unit-testable without a DOM.
 * @module dsh-reader/client/compare-dimensions
 */
import type { ReaderTemplateKey, ReaderTemplateSet } from '../core/types.ts';
/** The four research-paper comparison dimensions (display order). */
export declare const COMPARE_DIMENSIONS: readonly ReaderTemplateKey[];
/** The four survey / review comparison dimensions (display order). */
export declare const COMPARE_SURVEY_DIMENSIONS: readonly ReaderTemplateKey[];
/** The dimension list for one template set. */
export declare function compareDimensionsFor(set: ReaderTemplateSet): readonly ReaderTemplateKey[];
/** Cap on how many papers can be compared at once. */
export declare const COMPARE_MAX = 4;
/** Minimum papers to make a meaningful comparison. */
export declare const COMPARE_MIN = 2;
/** One paper in the compare set. */
export interface ComparePaper {
    /** Library rel path of the PDF. */
    rel: string;
    /** Display title (basename without extension). */
    title: string;
}
/** The cells of the dimension table: rel → dimension → free text. */
export type CompareCells = Record<string, Partial<Record<ReaderTemplateKey, string>>>;
/**
 * Normalize a compare set: dedupe, drop non-strings and empty entries, cap at
 * COMPARE_MAX. Kept in order of first appearance.
 */
export declare function clampCompareSet(compareSet: readonly string[]): string[];
/** Whether a set is ready to start a comparison (2..4 papers). */
export declare function isCompareReady(compareSet: readonly string[]): boolean;
/** Escape a pipe / newline so a cell survives a markdown table round-trip. */
export declare function escapeCell(text: string): string;
/** Basename of a rel path without its .pdf extension (a display title). */
export declare function titleFromRel(rel: string): string;
/**
 * Assemble a comparison document as markdown: a header listing every paper,
 * then ONE table whose rows are the dimensions and columns are the papers
 * (mirrors the on-screen dimension table: 行=维度、列=论文). Blank cells are
 * omitted (shown as '—') so the output stays readable.
 */
export declare function assembleComparisonMarkdown(papers: readonly ComparePaper[], cells: CompareCells, dimensions?: readonly ReaderTemplateKey[], dimensionLabels?: Partial<Record<ReaderTemplateKey, string>>): string;
//# sourceMappingURL=compare-dimensions.d.ts.map