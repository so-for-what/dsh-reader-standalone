/**
 * Auto-outline heuristics (pure): turn a PDF's text items (position, size and
 * font as pdf.js reports them) into section-heading rows.
 *
 * Papers exported without bookmarks need this, and the obvious implementation
 * (bucket items by baseline, keep the large ones) gets real papers wrong in
 * several independent ways. Each rule below exists because of one of them, and
 * dropping it brings back a symptom the user reported:
 *
 * 1. **Reading order.** PDF `y` grows *upwards*, so sorting by ascending `y`
 *    walks a page bottom-to-top and reverses its headings ("4 Zhejiang
 *    University" listed above "1 Ant Group"). Pages are emitted top-down and —
 *    on a two-column page — left column first, then right column, so the two
 *    columns are not interleaved.
 * 2. **Columns.** A baseline knows nothing about columns: a left-column line and
 *    whatever right-column line shares its `y` get concatenated ("In tasks such
 *    as insertion and object reori- 2 Preliminaries and Notation") and the
 *    heading is then dropped as "too long" — which is how "1 Introduction" and
 *    "2 Preliminaries" vanished. Runs separated by a wide gap that straddles
 *    the page's middle are split back into separate lines.
 * 3. **Fake small caps.** IEEE-style headings are printed as a big capital
 *    followed by a smaller rest ("II. R" + "ELATED" at 8pt). Treating the
 *    smaller runs as sub/superscripts deletes half the heading, so the line's
 *    size is the largest size that carries a real share of the characters
 *    (a lone oversized glyph in a formula therefore cannot inflate it), and the
 *    letter spacing is collapsed back into words.
 * 4. **Superscripts.** "1 Ant Group" is indistinguishable from "1 Introduction"
 *    to a regex, but its "1" is a 7pt affiliation marker. A heading number must
 *    be printed at the heading's own size, so the marker is compared against
 *    the line — that alone removes the affiliation block and table-of-contents
 *    debris.
 *
 * On top of those, running headers (text repeated on many pages), captions,
 * equations, author lists, figure labels, mid-sentence body lines and arXiv
 * side stamps are rejected, and headings the PDF broke across lines are
 * re-joined.
 *
 * Everything here is a pure function over plain data — no Node or DOM APIs — so
 * every rule is unit-testable from hand-written fixtures.
 * @module dsh-reader/core/outline
 */
import type { AutoOutlineRow } from './types.ts';
/** One text item, already reduced to the fields the heuristics need. */
export interface OutlineItem {
    /** The item's text (untrimmed; empties are ignored). */
    str: string;
    /** Left edge. */
    x: number;
    /** Baseline in PDF space: larger means higher on the page. */
    y: number;
    /** Rendered width (0 when the font provides no metrics). */
    width: number;
    /** Effective font size (> 0 for printable text). */
    size: number;
    /** Font face id, e.g. "f3" ('' when unavailable). */
    font: string;
}
/** One page's text items plus its box. */
export interface OutlinePage {
    width: number;
    height: number;
    items: OutlineItem[];
}
/** The document's body style plus the numbering convention it follows. */
interface BodyStyle {
    /** Dominant body font size. */
    size: number;
    /** Dominant body font face. */
    font: string;
    /** Whether any chapter is numbered with roman numerals (I, II, III …). */
    romanChapters?: boolean;
}
/**
 * Collapse letter-spacing artefacts of small-caps headings: a lone capital
 * followed by an all-capital word is one word ("R ELATED" → "RELATED",
 * "T ACTILE 3D G EOMETRY" → "TACTILE 3D GEOMETRY"). Real word breaks
 * ("DESIGN AND SETUP") and numbered labels ("I.", "A.") stay untouched,
 * because those tokens are longer than one character.
 */
export declare function collapseLetterSpacing(text: string): string;
/** The document's dominant body size and font face, weighted by characters. */
export declare function bodyStyle(pages: OutlinePage[]): BodyStyle;
/** Extract flat heading rows in reading order, with levels inferred. */
export declare function extractOutline(pages: OutlinePage[]): AutoOutlineRow[];
export {};
//# sourceMappingURL=outline.d.ts.map