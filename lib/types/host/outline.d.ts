/**
 * Auto-outline extraction. Many PDFs (papers exported without bookmarks) carry
 * no embedded outline, so the outline panel would be useless for them. This
 * service pulls each page's text layer with host-side pdf.js and hands the raw
 * items (position / size / font) to the pure heuristics in
 * `core/outline.ts` — the host's only job here is I/O and pdf.js plumbing, so
 * every judgement call about what counts as a heading is unit-testable without
 * a PDF file. The browser never parses the whole document.
 * @module dsh-reader/host/outline
 */
import type { AutoOutlineRow, ReaderEnvelope } from '../core/types.ts';
import type { LibraryService } from './library.ts';
/** Extracted auto outline rows. */
export interface AutoOutlineResult {
    /** Flat heading rows in reading order (client builds the tree). */
    rows: AutoOutlineRow[];
}
/**
 * Outline service: workspace-gated auto-outline extraction.
 */
export declare class OutlineService {
    private readonly library;
    constructor(library: LibraryService);
    /** Heuristically extract section headings for one library PDF. */
    auto(cwd: string, pdf: string): Promise<ReaderEnvelope<AutoOutlineResult>>;
}
//# sourceMappingURL=outline.d.ts.map