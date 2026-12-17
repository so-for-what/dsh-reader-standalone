/**
 * Glossary pure helpers (shared): one workspace-wide term→definition table
 * maintained across articles. A term key is its normalized (lowercased,
 * collapsed) form so the same concept never spawns two entries; lookups match
 * the current selection by substring containment so a selected sentence can
 * surface a known term. No Node or DOM APIs — unit-testable.
 * @module dsh-reader/core/glossary
 */
/** One glossary entry. */
export interface GlossaryEntry {
    /** Display term. */
    term: string;
    /** The definition (user-written or AI-assisted). */
    definition: string;
    /** Optional alternative names / aliases (normalized for lookup). */
    aliases?: string[];
    /** Epoch ms of the last edit. */
    updatedAt: number;
}
/** The persisted per-workspace glossary document. */
export interface GlossaryFile {
    /** Normalized term → entry. */
    terms: Record<string, GlossaryEntry>;
}
/** Normalize a term into its stable key. */
export declare function normalizeTerm(term: string): string;
/**
 * Match glossary entries against the current selection. Exact (term ==
 * selection) wins; otherwise entries whose term is contained in the selection
 * or whose term contains the whole selection are returned. Best matches first.
 */
export declare function matchGlossary(entries: readonly GlossaryEntry[], selection: string): GlossaryEntry[];
/** Render the whole glossary as a markdown document (export / backup). */
export declare function toGlossaryMarkdown(entries: readonly GlossaryEntry[], title?: string): string;
//# sourceMappingURL=glossary.d.ts.map