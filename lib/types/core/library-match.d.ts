/**
 * library-match: tell which recommender candidates the workspace already owns.
 *
 * The library follows the paper-inbox naming convention, so an arXiv id usually
 * lives in the file name (`gelstereo-tip-2607.12345v1.pdf`) while a hand-filed
 * paper only has a title. Two fingerprints are therefore checked — the id first
 * (exact), the normalized title second (what catches a renamed or archived PDF).
 *
 * Pure over strings so the matching rules are unit-testable without a library.
 * @module dsh-reader/core/library-match
 */
/** One PDF already present in the workspace's library. */
export interface LibraryPaper {
    /** Path relative to the library root (what the reader opens). */
    rel: string;
    /** File name without its extension — the title fingerprint. */
    title: string;
}
/** The minimum a record needs for matching (a ranked record also qualifies). */
export interface MatchablePaper {
    id: string;
    title: string;
}
/**
 * Shortest normalized title that may be matched.
 *
 * Below this, "a survey" or "tactile sensing" would match half the library;
 * 18 characters is roughly a two-word technical title.
 */
export declare const MIN_MATCH_TITLE = 18;
/** The versionless arXiv id inside a candidate id or file name ('' when none). */
export declare function arxivIdOf(value: string): string;
/**
 * Map each candidate to the library path that already holds it.
 *
 * A candidate matches when its arXiv id appears in some file name, or when the
 * two normalized titles contain each other. Unmatched candidates are simply
 * absent from the map.
 */
export declare function matchCandidatesToLibrary(candidates: readonly MatchablePaper[], papers: readonly LibraryPaper[]): Map<string, string>;
/** The library path already holding `candidate`, or '' when it is new. */
export declare function libraryPathFor(candidate: MatchablePaper, papers: readonly LibraryPaper[]): string;
//# sourceMappingURL=library-match.d.ts.map