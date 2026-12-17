/**
 * Table pure helpers (shared): convert a GFM markdown table to CSV (and
 * back), and locate a markdown table inside a (possibly prose-wrapped) model
 * reply. Used by the region-recognition "table" task (feature E) — the vision
 * model emits a markdown table, this module turns it into copyable CSV.
 * No Node or DOM APIs — unit-testable.
 * @module dsh-reader/core/table
 */
/** Split one markdown table row into its cells (respects escaped \|). */
export declare function splitMarkdownRow(line: string): string[];
/** Whether a line is a markdown table separator row (|---|...). */
export declare function isTableDivider(line: string): boolean;
/**
 * Parse the first markdown table in a text block into rows of cells. Returns
 * [] when no table is present. The header row is row 0; divider rows are
 * dropped.
 */
export declare function parseMarkdownTable(text: string): string[][];
/** Escape one cell for CSV output (RFC-style quoting). */
export declare function csvCell(value: string): string;
/** Convert parsed table rows to a CSV string. */
export declare function tableToCsv(rows: readonly ReadonlyArray<string | number>[]): string;
/** Rebuild a clean GFM markdown table from parsed rows. */
export declare function tableToMarkdown(rows: readonly ReadonlyArray<string | number>[]): string;
/** Extract and convert the first markdown table in a model reply to CSV. */
export declare function extractTableCsv(text: string): {
    markdown: string;
    csv: string;
    rowCount: number;
};
//# sourceMappingURL=table.d.ts.map