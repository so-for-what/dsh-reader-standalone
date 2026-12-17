/**
 * Reference-parsing pure helpers (shared): locate the References/Bibliography
 * section of a paper's full text, split it into numbered entries, and extract
 * the best-effort fields (title / authors / year / venue) that the references
 * panel shows and turns into BibTeX. Also `normalizeTitle`, the title
 * fingerprint reused by the citation graph (feature F).
 *
 * Everything here is a pure function over strings — no Node or DOM APIs — so
 * the heuristics are fully unit-testable.
 * @module dsh-reader/core/references
 */
/** One parsed reference. */
export interface ReferenceEntry {
    /** 1-based ordinal as it appears in the paper. */
    index: number;
    /** The normalized text the entry was parsed from (minus the marker). */
    raw: string;
    /** Best-effort title (may be empty when the style is unparsable). */
    title: string;
    /** Best-effort author string (may be empty). */
    authors: string;
    /** 4-digit year when one was found (may be ''). */
    year: string;
    /** Best-effort venue (journal / proceedings), may be ''. */
    venue: string;
}
/** Result of a references extraction (host fills the section, entries are pure). */
export interface ReferenceList {
    /** The section text the entries were parsed from ('' when none found). */
    section: string;
    entries: ReferenceEntry[];
    /**
     * How the section was located: a standard heading, a fallback "looks like
     * a numbered list" heuristic (scan / no heading), or nothing at all.
     */
    found: 'heading' | 'like' | 'none';
}
/**
 * Find the index just past the references-section heading, or -1 when no
 * heading is present or the heading sits in the first third of the text
 * (a paper that lists "References" mid-document usually means a citation-style
 * heading, not the end-of-paper list — we still accept it as a fallback).
 */
export declare function findReferencesStart(text: string): number;
/**
 * Locate where a numbered reference list *likely* begins when no standard
 * heading is found — the first line that opens a *bracketed* numbered entry
 * (`[1]`). Used as a fallback for scanned / oddly-structured PDFs whose list
 * has no "References" title. Deliberately avoids bare `1.` / `1)` markers:
 * body text routinely opens "1) Introduction"-style subsection headings, but
 * a real reference list is almost always `[n]`-bracketed. Returns the byte
 * index right before that line, or -1 when nothing reference-like is present.
 */
export declare function findReferenceLikeStart(text: string): number;
/** Whether a line opens a numbered reference entry. */
export declare function isEntryStart(line: string): boolean;
/**
 * Whether a line opens an UNNUMBERED reference entry.
 *
 * AAAI / ACM / NeurIPS author-year style prints no ordinal at all:
 *
 *   Beyer, L., Steiner, A., Pinto, A. S., …, et al. Paligemma: A versatile 3b
 *   vlm for transfer. arXiv preprint arXiv:2407.07726, 2024.
 *   Chen, K.; Long, Y.; and Shang, M. 2026. PIPHEN: Physical Interaction …
 *
 * `isEntryStart` only knows ordinals, so a whole bibliography of this shape
 * splits into zero entries — five of the thirteen papers in the reference
 * library were in exactly this style and contributed no citation edges at all.
 *
 * The signal is deliberately narrow: an author list (`Surname, Initials`) at the
 * start of the line, followed within the line by a 4-digit year or a `;`/`,` list
 * separator. Body prose almost never begins that way, and a wrapped line of a
 * previous entry starts with the continuation of a sentence, not a surname-comma.
 */
export declare function isUnnumberedEntryStart(line: string): boolean;
/** Strip a leading numbered marker ('[3]', '12.', '7)') from an entry. */
export declare function stripEntryMarker(raw: string): string;
/**
 * Split a references segment into raw entry strings, one per reference.
 *
 * Handles both shapes:
 *   - numbered (`[1] …`, `1. …`, `1) …`) — the original behaviour;
 *   - unnumbered author-year (`Chen, K.; Long, Y. 2026. Title.`) — when the
 *     segment contains no ordinal entry head at all, entry heads are recognised
 *     by `isUnnumberedEntryStart` instead. Choosing the mode per segment (rather
 *     than mixing both) keeps a numbered list from being re-split on surnames.
 *
 * Consecutive lines of one entry are joined (a hanging-indent style entry keeps
 * its wrapped lines). Lines before the first entry head (e.g. a "References"
 * heading that survived slicing) are skipped.
 */
export declare function splitReferenceEntries(segment: string, limit?: number): string[];
/**
 * Split "Author. Title." at the first period-space whose preceding token is a
 * real word (not a single-letter initial "J. "). Returns '' when no such
 * boundary exists — e.g. "K. Lee. Deep touch." splits at "Lee.", not "K.".
 */
export declare function splitAtRealSentence(raw: string): {
    head: string;
    rest: string;
};
/**
 * Best-effort field extraction from one reference raw string:
 *   [n] Authors. "Title." Venue, vol, pp, Year.
 *   [n] Authors, "Title", Venue, Year.                 (quoted title)
 *   [n] Authors. Title. Venue... Year                  (unquoted)
 * The quoted-title heuristic is the most reliable; otherwise the title is the
 * first sentence after the authors.
 */
export declare function parseReferenceEntry(raw: string, index: number): ReferenceEntry;
/** A minimal fingerprint for matching a reference against an in-library title. */
export declare function normalizeTitle(title: string): string;
/** A stable citation key from first author surname + year (or the ordinal). */
export declare function bibtexKey(entry: ReferenceEntry): string;
/** Build one BibTeX entry (article-shaped) from a parsed reference. */
export declare function toBibtex(entry: ReferenceEntry, entryType?: string): string;
/** A search URL that will find the reference online (Scholar query by title). */
export declare function scholarSearchUrl(title: string): string;
/** arXiv id embedded in a reference body, when present ('' otherwise). */
export declare function arxivIdIn(raw: string): string;
/**
 * Expand a bracket index expression like `[2]`, `[2,5,8]` or `[2-5]` into the
 * set of reference ordinals it selects (null → not a bracket expression).
 * Whitespace around numbers and commas is tolerated; reversed ranges (`[5-2]`)
 * are treated as the same set as `[2-5]`.
 */
export declare function expandIndexFilter(keyword: string): Set<number> | null;
/**
 * Match a reference against the live filter: a `[n]` / `[a,b]` / `[a-b]`
 * expression narrows by the entry's ordinal; anything else is a
 * case-insensitive substring over title / authors / venue / year / index / raw.
 */
export declare function referenceMatchesFilter(entry: ReferenceEntry, keyword: string): boolean;
/**
 * Extract a DOI from a reference body ('' when absent). Tolerates the odd
 * spacing a PDF text layer leaves inside the suffix, e.g.
 * "https://doi.org/10.1109/TRO. 2025.3576970" → "10.1109/TRO.2025.3576970".
 */
export declare function doiIn(raw: string): string;
/**
 * Best-effort direct link for a reference: prefer a DOI (wrapped in
 * doi.org), else the first http(s) URL in the body, else ''.
 */
export declare function entryLink(raw: string): string;
//# sourceMappingURL=references.d.ts.map