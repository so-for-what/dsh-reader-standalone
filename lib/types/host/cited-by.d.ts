/**
 * “Cited-by” service: for one library PDF, list the articles that cite it.
 *
 * Two layers, mirroring the reader's “in-library first, open web optional”
 * principle:
 *   1. library  — free, offline: the citing papers are the reverse edges of
 *      the in-library citation graph (a citing paper's references contains
 *      the target's title, so everything needed is already on disk). Reuses
 *      CitationService.build (which also feeds the citation-graph panel).
 *   2. online   — optional, networked: OpenAlex (free, no API key) locates the
 *      work by title (confidence-checked) and returns the open-web citing
 *      works, so the reader can look past what is already in the library.
 *
 * The fetch implementation is injectable for tests, like the recommend
 * sources' `fetchImpl` pattern. All URL construction / JSON parsing stays in
 * core/citations.ts (pure, unit-tested) — this service only does the gated
 * graph reuse + the two HTTP calls.
 * @module dsh-reader/host/cited-by
 */
import type { ReaderEnvelope } from '../core/types.ts';
import { type CitedByLibraryItem, type CitedByOnlineItem } from '../core/citations.ts';
import type { CitationService } from './citations.ts';
import type { WorkspaceGate } from './gate.ts';
/** Result of the online query. */
export interface CitedByOnlineResult {
    /** The located OpenAlex work, when the title matched with confidence. */
    located: CitedByOnlineItem | null;
    /** The open-web citing works (empty when nothing located / no citations). */
    items: CitedByOnlineItem[];
}
/**
 * Workspace-gated cited-by service: in-library reverse citations (free) plus
 * an optional OpenAlex lookup for the open web.
 */
export declare class CitedByService {
    private readonly gate;
    private readonly citations;
    private readonly fetchImpl;
    constructor(gate: WorkspaceGate, citations: CitationService, fetchImpl?: typeof fetch);
    /** Who in the library cites the given PDF (free; reuse of the citation graph). */
    library(cwd: string, rel: string): Promise<ReaderEnvelope<{
        items: CitedByLibraryItem[];
    }>>;
    /** Who cites the title on the open web (OpenAlex; network call). */
    online(cwd: string, title: string): Promise<ReaderEnvelope<CitedByOnlineResult>>;
}
//# sourceMappingURL=cited-by.d.ts.map