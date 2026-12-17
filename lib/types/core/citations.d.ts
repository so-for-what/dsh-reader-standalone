/**
 * Citation-graph pure helpers (shared): match each library paper's reference
 * list against the other in-library papers' titles (no external API — the
 * ["who cites whom"] data comes straight from the PDF reference text), and lay
 * the resulting graph out on a circle for the SVG panel.
 *
 * Titles come from FILE NAMES (paper-inbox convention:
 * `force-guided-tactile-world-model-2606.11184v1.pdf`), while references print
 * the human title. `citeTitleFingerprint` bridges the two — it drops the arXiv
 * id tail a file name carries but a citation never does, then applies
 * `normalizeTitle`. Matching also accepts a long-enough title PREFIX, because
 * the paper-inbox name truncates long titles. Both corrections are needed: with
 * only the old containment test, every edge of a paper-inbox library was
 * silently dropped (the panel showed N nodes and 0 edges).
 *
 * Everything here is pure — unit-testable.
 * @module dsh-reader/core/citations
 */
/** One paper in the citation graph. */
export interface CitePaper {
    /** Library rel path of the PDF. */
    rel: string;
    /** Display title (basename without extension). */
    title: string;
}
/** Raw reference strings of one paper (the extracted reference list). */
export interface CitePaperRefs {
    paper: CitePaper;
    refs: string[];
}
/** One directed citation edge: `source` cites `target`. */
export interface CiteEdge {
    source: string;
    target: string;
    /** Reason snippet for the UI tooltip (the matching reference text). */
    via?: string;
}
/** The whole-graph shape the panel renders. */
export interface CiteGraph {
    papers: CitePaper[];
    edges: CiteEdge[];
}
/**
 * The fingerprint used to match a library paper against citation strings.
 *
 * Two normalizations on top of `normalizeTitle`: the paper-inbox arXiv id tail
 * is dropped (a reference prints "arXiv 2026", never "2606.11184v1"), and the
 * remaining punctuation/hyphen noise is folded to spaces.
 *
 * Without the id strip the file-name title can *never* be contained in a real
 * reference — which is exactly why every edge of a paper-inbox library came out
 * empty (the id sits at the end of the file name, so the containment test could
 * not hold at either end).
 */
export declare function citeTitleFingerprint(title: string): string;
/** Whether a reference block appears to cite a given paper title. */
export declare function referenceCitesPaper(reference: string, title: string): boolean;
/**
 * Build the citation graph: an edge source→target for every paper whose
 * reference list cites another in-library paper's title. The `via` snippet is
 * the matching reference text (trimmed) for the tooltip.
 */
export declare function buildCitationGraph(papersWithRefs: readonly CitePaperRefs[]): CiteGraph;
/** One laid-out node (circle position + paper). */
export interface CiteLayoutNode {
    paper: CitePaper;
    angle: number;
    x: number;
    y: number;
}
/**
 * Lay paper nodes on a circle (radius `r`, centered at `cx,cy`), starting at
 * -90° (top) going clockwise. Deterministic and pure for tests.
 */
export declare function layoutCircle(papers: readonly CitePaper[], cx: number, cy: number, r: number): CiteLayoutNode[];
/** Quick per-paper stats for the panel header. */
export declare function citeStats(graph: CiteGraph): {
    nodes: number;
    edges: number;
    citing: number;
};
/** One inbound citation of a paper from the library's own graph. */
export interface CitedByLibraryItem {
    /** The in-library PDF that cites the target. */
    rel: string;
    /** Display title of the citing paper. */
    title: string;
    /** The matching reference snippet (for the tooltip / context). */
    via?: string;
}
/**
 * Reverse-derived “cited-by” list of one target paper from the whole-library
 * graph: every edge whose `target` is the given rel, with its source resolved
 * to a paper. Deterministic order (respects the graph's edge order, deduped).
 */
export declare function citedByFromGraph(graph: CiteGraph, rel: string): CitedByLibraryItem[];
/** One citing article from the open web (OpenAlex). */
export interface CitedByOnlineItem {
    /** OpenAlex work id (the raw `openalex.org/W…` url is kept separately). */
    openalexId: string;
    title: string;
    /** Publication year ('' when unknown). */
    year: string;
    /** How many works cite this citing paper ('' when unknown). */
    citedByCount: string;
    /** Best-effort DOI → doi.org link ('' when none). */
    doi: string;
    /** OpenAlex work page URL. */
    url: string;
}
/** Build the OpenAlex title-search URL (works/works) for locating a work. */
export declare function openAlexWorkSearchUrl(title: string): string;
/** Build the OpenAlex cited-by URL (who cites the given OpenAlex work id). */
export declare function openAlexCitedByUrl(workId: string, perPage?: number): string;
/** Coerce one OpenAlex work result into a CitedByOnlineItem. */
export declare function parseOpenAlexWork(raw: unknown): CitedByOnlineItem;
/** Parse an OpenAlex works JSON payload into a list of citing articles. */
export declare function parseOpenAlexCitedBy(json: unknown): CitedByOnlineItem[];
/**
 * Locate a work on OpenAlex by searching its title: returns the top hit when
 * its normalized title is contained in (or contains a long-enough prefix of)
 * the query — a confidence check so a wrong top-1 never masquerades as the
 * paper. Returns null when nothing plausibly matches.
 */
export declare function matchOpenAlexWork(json: unknown, query: string): CitedByOnlineItem | null;
//# sourceMappingURL=citations.d.ts.map