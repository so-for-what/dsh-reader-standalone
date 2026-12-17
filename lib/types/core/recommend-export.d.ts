/**
 * Export one batch of recommender candidates as Markdown, CSV or BibTeX.
 *
 * Pure string builders — no DOM, no clipboard, no file system — so the panel can
 * offer all three formats with one code path and the shapes stay unit-testable.
 * The Markdown table is what a topic-selection report wants (score + verdict +
 * the model's fit note); the CSV is what a spreadsheet wants; the BibTeX is what
 * a reference manager wants.
 * @module dsh-reader/core/recommend-export
 */
import type { RecommenderCandidate } from './types.ts';
/** Supported export formats. */
export type CandidateExportFormat = 'markdown' | 'csv' | 'bibtex';
/** Every format, in the order the panel offers them. */
export declare const CANDIDATE_EXPORT_FORMATS: readonly CandidateExportFormat[];
/**
 * Stable citation key for one candidate: surname + year + the id's tail.
 *
 * The id tail is what keeps two same-author same-year papers (common in a
 * single batch) from colliding — BibTeX silently drops duplicates.
 */
export declare function candidateCiteKey(candidate: RecommenderCandidate): string;
/** Markdown table of one batch, in the order shown on screen. */
export declare function candidatesToMarkdown(candidates: readonly RecommenderCandidate[]): string;
/** CSV of one batch, with a stable header row. */
export declare function candidatesToCsv(candidates: readonly RecommenderCandidate[]): string;
/** One arXiv-flavoured BibTeX entry per candidate. */
export declare function candidatesToBibtex(candidates: readonly RecommenderCandidate[]): string;
/** Render one batch in the requested format. */
export declare function exportCandidates(candidates: readonly RecommenderCandidate[], format: CandidateExportFormat): string;
/** Suggested download file name for one format. */
export declare function exportFileName(format: CandidateExportFormat, stamp?: Date): string;
//# sourceMappingURL=recommend-export.d.ts.map