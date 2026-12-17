/**
 * Review-index maintenance (pure): keep a directory's markdown index in step
 * with the files beside it.
 *
 * Two hosts use this module:
 *
 * - `正式/评价.md` — the value index of the formal archive. One row per article
 *   in 价值总表 plus one `###` section per article in 详评.
 * - `tmp/待读清单.md` — the staging list. One row per freshly downloaded PDF,
 *   removed the moment the paper is filed into `正式/`.
 *
 * Why it exists: the index is what makes the archive useful ("which of these do
 * I actually want to read"), but keeping it in step by hand is exactly the kind
 * of chore that rots. Every file operation (download, promote, move, delete) is
 * a chance to forget. The surgery here is deliberately textual: the file is the
 * user's own document, so anything this module does not understand must survive
 * byte for byte.
 *
 * Identity is a link: each row/section carries the index entry as a Markdown
 * link to the item beside it (`[Title](./folder/)`). A link is machine-readable,
 * survives renames when rewritten, renders as a click-to-open affordance, and
 * never collides the way two similar titles do. Legacy rows written by hand
 * without a link are adopted on first match (normalized title containment) and
 * upgraded in place.
 *
 * No Node or DOM APIs — fully unit-testable.
 * @module dsh-reader/core/review-index
 */
/** The value-index file kept beside the formal archive's article folders. */
export declare const REVIEW_FILE_NAME = "\u8BC4\u4EF7.md";
/** The staging list kept beside the freshly downloaded PDFs. */
export declare const PENDING_FILE_NAME = "\u5F85\u8BFB\u6E05\u5355.md";
/** What the operator must still fill in on a freshly created entry. */
export declare const TODO_CELL = "\u5F85\u8865";
/** Header text of the table column carrying the one-line verdict. */
export declare const SUMMARY_COLUMN = "\u4E00\u53E5\u8BDD\u7ED3\u8BBA";
/** Bullet label of the same verdict inside a 详评 section. */
export declare const SUMMARY_BULLET = "\u4E00\u53E5\u8BDD";
/** One item the index describes. */
export interface ReviewEntry {
    /** Stable identity: the item's name directly under the index directory. */
    key: string;
    /** Human title for the row and the section heading. */
    title: string;
    /** Whether the item is a directory (link gets a trailing slash). */
    isDir: boolean;
}
/** One parsed row of an index table. */
export interface ReviewTableRow {
    /** 0-based line index in the source text. */
    line: number;
    /** The raw source line. */
    raw: string;
    /** Split cell texts (trimmed), without the leading/trailing pipes. */
    cells: string[];
    /** Link key when the row carries one ('' otherwise). */
    key: string;
}
/**
 * One verdict as a single line of markdown.
 *
 * Newlines are what the sync must never introduce: a raw newline inside a table
 * cell breaks the table, so wrapped prose is folded back into one line. The
 * operator's own `（待补）` / `待补` placeholder collapses to the empty string so
 * it reads as "not filled in yet" rather than as content.
 */
export declare function collapseSummary(text: string): string;
/** Whether a verdict cell holds nothing the operator wrote (empty or 待补). */
export declare function isSummaryEmpty(value: string): boolean;
/** One `###` section of the detail region. */
export interface ReviewSection {
    /** 0-based line index of the heading. */
    headingLine: number;
    /** 0-based inclusive first line of the section (the heading). */
    start: number;
    /** 0-based exclusive end of the section. */
    end: number;
    /** Heading text with the link markup stripped. */
    title: string;
    /** Link key when the heading carries one ('' otherwise). */
    key: string;
    /** 0-based line index of the `- **一句话**：` bullet (undefined when absent). */
    summaryLine?: number;
    /** Collapsed verdict text of that bullet (undefined when it has no bullet). */
    summaryText?: string;
}
/** The structural view of one index file. */
export interface ReviewIndexView {
    lines: string[];
    /** 价值总表's data rows (empty when the file has no table). */
    rows: ReviewTableRow[];
    /** Detail-region sections in source order. */
    sections: ReviewSection[];
    /** Heading line index whose text contains 总表 (undefined when absent). */
    tableHeadingLine?: number;
    /** Line index of the table's `| … |` header row (undefined when no table). */
    tableHeaderLine?: number;
    /** Line index of the table's `|---|` separator row (undefined when no table). */
    tableSeparatorLine?: number;
    /** Heading line index whose text contains 详评 (undefined when absent). */
    detailHeadingLine?: number;
    /** Column index of the verdict cell in 价值总表 (undefined when no such column). */
    summaryColumn?: number;
}
/** The outcome of one index mutation. */
export interface ReviewMutation {
    text: string;
    /** Whether the text differs from the input. */
    changed: boolean;
    /** Whether a legacy (link-less) entry was adopted by title match. */
    adopted?: boolean;
}
/** The outcome of a one-line-verdict sync, with a count for the caller. */
export interface SummarySync extends ReviewMutation {
    /** How many entries had one side rewritten. */
    synced: number;
}
/** The link destination for one entry (`./<key>` plus a slash for folders). */
export declare function linkTargetOf(entry: Pick<ReviewEntry, 'key' | 'isDir'>): string;
/**
 * The key carried by a Markdown link destination, or '' when there is none.
 *
 * Accepts the shapes a hand-written or generated row may hold: bare,
 * angle-bracketed, percent-encoded, with or without a `./` prefix and a
 * trailing slash (which only marks a directory).
 */
export declare function keyOfLinkTarget(destination: string): string;
/** The first link destination in one line of markdown, or ''. */
export declare function firstLinkTarget(line: string): string;
/** The first link label in one line of markdown, or ''. */
export declare function firstLinkLabel(line: string): string;
/**
 * Structure one index file. Everything the module later edits is located here
 * once, so the mutators never have to re-guess the layout.
 */
export declare function parseReviewIndex(text: string): ReviewIndexView;
/**
 * How much two titles overlap: shared words over the shorter title's length.
 *
 * The shorter title is the denominator so that a long full title still matches
 * its short folder name (`… Survey` vs `… Embodied AI`).
 */
export declare function titleOverlap(a: string, b: string): {
    ratio: number;
    shared: number;
};
/** The `[Title](./key/)` cell. */
export declare function renderEntryLink(entry: ReviewEntry): string;
/** One 价值总表 row: title link, then the cells the operator fills in later. */
export declare function renderReviewRow(entry: ReviewEntry, date: string): string;
/** One 详评 section, mirroring the template the index file documents. */
export declare function renderReviewSection(entry: ReviewEntry): string;
/** One 待读清单 row: title link, source, download date. */
export declare function renderPendingRow(entry: ReviewEntry, source: string, date: string): string;
/** The whole-file template for a 待读清单 that does not exist yet. */
export declare function pendingIndexTemplate(): string;
/** The whole-file template for a value index that does not exist yet. */
export declare function reviewIndexTemplate(): string;
/**
 * Add one entry to a value index: a 价值总表 row plus a 详评 section.
 *
 * Idempotent by key. A hand-written entry without a link is adopted by
 * normalized-title containment and relinked in place, so the archive's history
 * keeps its place in the file instead of being duplicated at the bottom.
 */
export declare function upsertReviewEntry(text: string, entry: ReviewEntry, date: string): ReviewMutation;
/**
 * Remove one entry from a value index: its table row and its whole 详评 section.
 *
 * A deleted article must not linger in the value index — the file answers
 * "which of these do I want to read", and a paper that is gone is not an answer.
 */
export declare function removeReviewEntry(text: string, entry: Pick<ReviewEntry, 'key' | 'title'>): ReviewMutation;
/** Relink one entry (a rename, or a move that keeps it in the same index). */
export declare function relinkReviewEntry(text: string, from: Pick<ReviewEntry, 'key' | 'title'>, to: ReviewEntry): ReviewMutation;
/** Add or refresh one row of the staging list (idempotent by key). */
export declare function upsertPendingRow(text: string, entry: ReviewEntry, source: string, date: string): ReviewMutation;
/** Remove one row from the staging list (the paper has been filed elsewhere). */
export declare function removePendingRow(text: string, entry: Pick<ReviewEntry, 'key' | 'title'>): ReviewMutation;
/** The keys an index file already describes, in source order. */
export declare function indexedKeys(text: string): string[];
/**
 * Which side of the index the caller just edited.
 *
 * This is the whole conflict rule, and it is deliberately an *input* rather than
 * something the module infers: two places hold the same verdict (the 价值总表
 * cell and the 详评 bullet), so when they disagree someone has to decide which
 * one is the news. That someone is the caller, because only it knows which text
 * the save came from — the module sees two files' worth of state and no history.
 *
 * @see syncSummaries
 */
export type SummarySide = 'table' | 'detail';
/**
 * Which side of the index a whole-file save changed, per entry.
 *
 * A textarea save carries only the new text, so the edited side has to be
 * *derived* — by comparing against what was on disk. Without this the sync has
 * to guess, and guessing wrong means overwriting the half the operator just
 * typed. The comparison is per entry and per side, which is what makes a save
 * that touches several papers work at once.
 *
 * Entries are identified by link key (never by title), so a table row and a
 * 详评 section are matched the same way the rest of this module matches them.
 */
export declare function detectEditedSides(previous: string, next: string): Map<string, SummarySide>;
/**
 * Keep one entry's 价值总表 verdict and 详评 verdict in step.
 *
 * Both places answer the same question ("what is this paper's one-line verdict"),
 * and until this existed they were two independent texts: the operator wrote the
 * verdict under 详评, where the reasoning lives, and the table — the thing he
 * scans — kept showing `待补` forever. Nothing was broken; the module simply
 * never read one into the other.
 *
 * The rule, in order:
 *
 * 1. **Identical → nothing.** (The common case once synced.)
 * 2. **The side the caller did NOT just edit is authoritative for the copy.**
 *    That is what makes a write to the file idempotent: the save that carries a
 *    new verdict copies it across, and running again copies the same value.
 * 3. **An empty/待补 side is always filled**, whichever side was edited: a
 *    placeholder is not an opinion, so filling it can never destroy one. This is
 *    the clause that fills eleven `待补` cells from verdicts already written
 *    under 详评, without touching a single word the operator wrote.
 * 4. **Two different non-empty verdicts with the edited side empty on paper**
 *    cannot happen (that is case 3); two *different* non-empty verdicts with the
 *    edited side given resolve to the edited side — the most recent intent.
 *
 * Never introduces a newline into a table cell, and never touches a row/section
 * that has no link key (a hand-written entry this module does not own).
 *
 * @param text - the whole index file.
 * @param edited - which side the save came from. Either one side for the whole
 *   file (a targeted write), a per-entry map (`detectEditedSides` on a whole-file
 *   save), or `undefined` for "no edit" (an automatic reconcile pass, which may
 *   only fill placeholders).
 * @returns the possibly rewritten file plus how many entries changed.
 */
export declare function syncSummaries(text: string, edited?: SummarySide | ReadonlyMap<string, SummarySide>): SummarySync;
//# sourceMappingURL=review-index.d.ts.map