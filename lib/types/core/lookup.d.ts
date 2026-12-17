/**
 * Lookup clues: the “I already know which paper this is” path into the reader.
 *
 * Every other way of finding papers here starts from “you do not know the
 * paper” — a research need gets translated, expanded and fuzzily recalled.
 * When the user DOES know the paper (a title they saw in a talk, an arXiv id
 * from a reply, an author whose work they follow, a DOI on a journal page),
 * forcing that knowledge through the recall funnel is strictly worse: the
 * answer exists verbatim upstream, and the funnel can only re-derive it after
 * spending model quota.
 *
 * This module is the pure half: parse whatever the user pasted into structured
 * clues, and score each fetched record against those clues. It knows nothing
 * about HTTP or the model, so both rules are unit-testable without a network.
 *
 * Three design commitments:
 *
 * 1. **Parsing is conservative about identity, permissive about text.** An
 *    arXiv id or DOI found anywhere in the paste is trusted as an exact anchor
 *    (they are self-identifying), but everything else stays “free text” that
 *    the caller may treat as a title. We never invent a DOI or an id from a
 *    number that merely looks like one.
 * 2. **Author/period splitting only fires on real citation shapes.** A title
 *    legitimately contains commas (“Tactile Sensing: A Review, Part II”), so
 *    treating “text before the first comma” as an author list would silently
 *    search for the wrong thing. Splitting requires the whole string to look
 *    like `Authors. Title. Year`.
 * 3. **Scoring never invents a match.** A candidate that does not resemble the
 *    clues keeps a low score instead of being promoted to fill the list — the
 *    panel shows why each row matched, and an honest “weak match” is more
 *    useful than a confident wrong one.
 * @module dsh-reader/core/lookup
 */
/** Structured clues parsed out of whatever the user pasted. */
export interface LookupClues {
    /** Normalized arXiv id (no `arXiv:` prefix, no version suffix), '' when none. */
    arxivId: string;
    /** Bare DOI (`10.xxxx/...`), '' when none. */
    doi: string;
    /** The paper title, '' when the paste carried no title-like text. */
    title: string;
    /** Author names as written, most specific first. */
    authors: string[];
    /** Four-digit publication year, '' when none. */
    year: string;
}
/** Hard cap on how many author names one lookup may carry. */
export declare const MAX_LOOKUP_AUTHORS = 4;
/** Empty clues (the identity element). */
export declare function emptyClues(): LookupClues;
/**
 * Whether a query is entirely CJK, i.e. one that every configured source will
 * almost certainly answer with nothing.
 *
 * arXiv, Semantic Scholar and OpenAlex index English metadata. A Chinese title
 * pasted from a Chinese-language note or a translated abstract therefore has no
 * chance of matching, and the failure is silent — the caller must say WHY
 * instead of showing an empty list, which reads as “this paper does not exist”.
 */
export declare function isCjkOnlyQuery(raw: string): boolean;
/** Whether anything at all can be looked up with these clues. */
export declare function hasAnyClue(clues: LookupClues): boolean;
/**
 * Whether these clues identify one paper by *identifier* rather than by
 * description. An id/DOI hit is authoritative: the source either has that
 * record or does not, so the caller can skip ranking entirely.
 */
export declare function isExactAnchor(clues: LookupClues): boolean;
/** Drop a trailing `vN` version suffix from an arXiv id. */
export declare function stripArxivVersion(id: string): string;
/** Pull an arXiv id out of a URL, a `arXiv:` prefix, or bare text. */
export declare function extractArxivId(raw: string): string;
/** Bare DOI without the `https://doi.org/` wrapper or a trailing `doi:` label. */
export declare function extractDoi(raw: string): string;
/**
 * Split a reference-style line into author list + title.
 *
 * Only fires on the shape a bibliography actually uses — `Authors. Title. Year`
 * (or `Authors. Title, in: Venue, Year`) — and only when the leading segment
 * reads as a name list. Everything else stays one title string, because a false
 * positive here searches for the wrong paper and the user never finds out why.
 */
export declare function splitCitationLine(text: string): {
    authors: string[];
    title: string;
};
/**
 * Split `A, B and C` into names, accepting only name-shaped segments.
 *
 * This is a **tokenizer, not an intent check**: `Tactile Sensing, A Review` is
 * two two-word capitalised segments and splits happily. Deciding whether a
 * string is an author list at all is `splitCitationLine`'s job — it additionally
 * requires the tail to read as a title. Keep that split: name-shape alone has no
 * way to tell a title's comma from a name list's, and guessing here would
 * silently search for the wrong paper.
 */
export declare function splitAuthorList(text: string): string[];
/**
 * A person name in bibliography form.
 *
 * Two independent shapes, because the reader's library mixes both:
 * - **Latin**: 2–4 capitalised tokens, initials allowed (`V. Koltun`,
 *   `Chen Chen`), no digits.
 * - **CJK**: 2–4 Han characters with no spaces (`蔡俊煜`, `陈景润`). Requiring two
 *   Latin words rejected every Chinese name outright, which made a Chinese
 *   `作者：` field silently search for nothing.
 *
 * Both reject sentences, so a title can never masquerade as a name here.
 */
export declare function looksLikePersonName(value: string): boolean;
/** A title is prose, not a name list: it has a lowercase word and real length. */
export declare function looksLikeTitle(value: string): boolean;
/**
 * Parse free text into clues.
 *
 * Accepts, in any combination: an arXiv URL, `arXiv:2405.12345`, a bare arXiv
 * id, a DOI or doi.org link, a reference-style line, or a plain title. Anything
 * that survives identification becomes the title — which is what makes “paste
 * whatever you have” a single box instead of a form with a mode switch.
 */
export declare function parseLookupClues(raw: string): LookupClues;
/** Identity-bearing words of a title (normalized, stopwords dropped). */
export declare function titleWords(title: string): string[];
/**
 * How much two titles name the same paper, 0..1.
 *
 * Two independent signals, because each fails on a different shape:
 * - the **word-set Jaccard index** survives word order and punctuation noise;
 * - the **containment ratio** survives a subtitle being present on one side
 *   only (“Tactile Representation Learning” vs “Tactile Representation
 *   Learning: A Survey”), which Jaccard scores far too low.
 * The score is the larger of the two, so neither shape is systematically
 * under-scored.
 */
export declare function titleSimilarity(left: string, right: string): number;
/**
 * Whether one author list plausibly contains the author the user named.
 *
 * Surname equality is required; the given name may match as a full name OR as
 * an initial (`V. Koltun` vs `Vladlen Koltun`), which is how bibliographies
 * actually differ from arXiv metadata.
 */
export declare function authorMatches(wanted: string, haystack: string): boolean;
/**
 * A fetch-agnostic record the scorer can judge.
 *
 * Deliberately a structural superset of the recommender's `PaperRecord` (same
 * required fields, plus the optional DOI): the host adapters produce these and
 * the panel renders them through the same candidate type, so the two pipelines
 * can never drift into different shapes.
 */
export interface LookupRecord {
    id: string;
    source: string;
    title: string;
    authors: string;
    published: string;
    /** Landing/abs page, '' when the source only knows an id. */
    absUrl: string;
    /** Direct PDF link; '' for sources that do not host one (OpenAlex). */
    pdfUrl: string;
    /** Full abstract as the source reports it ('' when absent). */
    abstract: string;
    doi?: string;
    venue?: string;
    citationCount?: number;
}
/** One scored candidate plus the human reason it matched. */
export interface ScoredLookup<T extends LookupRecord = LookupRecord> {
    record: T;
    /** 0..100, comparable across sources. */
    score: number;
    verdict: 'high' | 'medium' | 'low';
    /** Why it matched, one short Chinese phrase per signal. */
    matchedBy: string[];
}
/**
 * Score one fetched record against the user's clues.
 *
 * Order of authority: an identifier hit outranks any textual similarity — when
 * the arXiv id matches, nothing else can change the conclusion. Textual scoring
 * combines title similarity with author/year corroboration, so “same title,
 * wrong authors, ten years earlier” (a real hazard for a re-titled preprint)
 * does not land at the top by title alone.
 */
export declare function scoreLookupRecord<T extends LookupRecord>(record: T, clues: LookupClues): ScoredLookup<T>;
/**
 * Every identity a record carries, normalized for comparison.
 *
 * A paper does not have ONE id: Semantic Scholar reports the arXiv id as its id
 * and the DOI in `externalIds.DOI`, while OpenAlex reports the DOI as its id and
 * has no arXiv id at all. Keying on a single string listed such a paper twice,
 * and no amount of normalizing one id fixes it — the two sources simply speak
 * different id spaces. So a record's identity is the SET of ids it knows, and
 * two records are the same paper when any member overlaps.
 */
export declare function recordKeys(record: Pick<LookupRecord, 'id' | 'doi'>): string[];
/**
 * The primary de-duplication key for one record (the first of `recordKeys`).
 *
 * Exported for tests and for callers that need a single stable string; the
 * ranking itself de-dupes on the whole set (see `rankLookupRecords`).
 */
export declare function recordKey(record: Pick<LookupRecord, 'id' | 'doi'>): string;
/** Rank records by score (stable: ties keep source order), de-duplicated by paper. */
export declare function rankLookupRecords<T extends LookupRecord>(records: readonly T[], clues: LookupClues, limit?: number): ScoredLookup<T>[];
//# sourceMappingURL=lookup.d.ts.map