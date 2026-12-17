/**
 * Lookup service: find a paper you can already name.
 *
 * The recommend funnel answers “what should I read about X?”. This answers the
 * opposite question — “where is this specific paper?” — and it must not spend
 * model quota doing it, because the answer is already indexed somewhere.
 *
 * Three sources, each covering a shape the others miss:
 *
 * - **arXiv** — authoritative for preprints. Ids are fetched through `id_list`
 *   (an exact fetch, not a search), titles through a verbatim `all:"..."` query,
 *   authors through `au:"..."` combined with the title/year when known.
 * - **Semantic Scholar** — a real index with venues and citation counts, and it
 *   covers published work arXiv does not. Its `/paper/search/match` endpoint is
 *   built for exactly this: give it a title, get the one paper it is.
 * - **OpenAlex** — free, no key, and the only one that reliably resolves a DOI
 *   to a title/venue. Used as the DOI resolver and the cross-check for work that
 *   lives outside arXiv and appears thin in S2.
 *
 * The fetch implementation is injectable (`fetchImpl`), like the recommend
 * sources, so the routing/parsing rules are testable without a network.
 * @module dsh-reader/host/lookup
 */
import type { ReaderEnvelope } from '../core/types.ts';
import { emptyClues, type LookupClues, type LookupRecord } from '../core/lookup.ts';
import type { PaperRecord } from './recommend.ts';
import type { WorkspaceGate } from './gate.ts';
import type { RecommenderCandidate } from '../core/types.ts';
/** arXiv `id_list` URL — an exact fetch by id, no relevance search. */
export declare function arxivIdListUrl(ids: readonly string[], maxResults?: number): string;
/**
 * arXiv search URL built from the clues.
 *
 * Each clue is ANDed when another one is present (author + title is a much
 * better query than either alone) but a single clue stands alone. A title-like
 * clue is quoted verbatim in `all:`, which is the only form that survives
 * titles carrying coined names.
 */
export declare function arxivClueQueryUrl(clues: LookupClues, maxResults?: number): string;
/** Semantic Scholar title-match URL (their purpose-built “the paper is this”). */
export declare function semanticScholarMatchUrl(title: string): string;
/** Semantic Scholar paper URL by S2 / arXiv / DOI id (used for the DOI path). */
export declare function semanticScholarPaperUrl(id: string): string;
/** OpenAlex single-work URL by DOI (the DOI resolver). */
export declare function openAlexDoiUrl(doi: string): string;
/** OpenAlex search URL, constrained to title words when a title is given. */
export declare function openAlexLookupUrl(clues: LookupClues, perPage?: number): string;
/** One arXiv Atom record → the recommender's paper shape. */
export declare function parseArxivEntries(xml: string): PaperRecord[];
/** One S2 paper record → the shared record shape (null when unusable). */
export declare function parseS2LookupRecord(raw: unknown): LookupRecord | null;
/** OpenAlex's inverted abstract index → plain text ('' when absent). */
export declare function openAlexAbstract(inverted: unknown): string;
/** One OpenAlex work → the shared record shape (null when unusable). */
export declare function parseOpenAlexLookupRecord(raw: unknown): LookupRecord | null;
/** The `data` array of an S2 title-match response (0 or 1 entries). */
export declare function parseS2MatchResponse(json: unknown): unknown[];
/** The `results` array of an OpenAlex works response. */
export declare function parseOpenAlexResults(json: unknown): unknown[];
/** One lookup result, shaped for the recommend panel's candidate list. */
export interface LookupResult {
    /** The clues actually used (echoed so the panel can show what it searched). */
    clues: LookupClues;
    /** Ranked candidates, best first. */
    candidates: RecommenderCandidate[];
    /** Sources consulted successfully. */
    usedSources: string[];
    /** Source labels that failed (a partial answer is still an answer). */
    failedSources: string[];
    /** How many raw records were fetched before ranking. */
    fetched: number;
    /**
     * A machine-readable reason the answer is empty that the panel must render
     * (currently: a CJK-only query against English-only indexes). Absent = the
     * empty result speaks for itself.
     */
    emptyReason?: 'cjk-only';
}
/**
 * Workspace-gated clue lookup: parse what the user pasted, query the sources
 * that can answer it, and rank the records against the clues.
 *
 * Never throws: each source is independent, and one failing must not hide what
 * the others found (the same rule the recommend pool follows).
 */
export declare class LookupService {
    private readonly gate;
    private readonly fetchImpl;
    constructor(gate: WorkspaceGate, fetchImpl?: typeof fetch);
    /**
     * Run one lookup.
     * @param cwd - workspace root (must pass the gate).
     * @param raw - whatever the user pasted (title / id / DOI / author / citation).
     * @param overrides - explicit field values from the expanded form; they win
     *   over the parsed ones so a user correcting one field does not have to
     *   re-type the rest.
     */
    lookup(cwd: string, raw: string, overrides?: Partial<Pick<LookupClues, 'title' | 'authors' | 'year' | 'arxivId' | 'doi'>>): Promise<ReaderEnvelope<LookupResult>>;
    /** One scored record → the panel's candidate shape. */
    private toCandidate;
    /** GET text with retries for 429/5xx and a per-call timeout. */
    private fetchText;
    /** GET JSON with retries; an S2 key is attached when one is configured. */
    private fetchJson;
    /** Shared retry/timeout wrapper — the one place a lookup talks to the network. */
    private fetchWithRetry;
    /** Walk the library for its PDFs (depth-capped, best-effort). */
    private libraryPapers;
}
/** Empty clues re-exported so hosts do not need a second import path. */
export { emptyClues };
//# sourceMappingURL=lookup.d.ts.map