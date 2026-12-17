/**
 * Knowledge-base pure helpers (shared): group a paper's markdown notes
 * (`<base>.summary.md` / `<base>.annotations.md` / same-dir `评价.md`) under
 * its article, decide which papers count as "read" for the ask-only-over-read
 * mode, and assemble the whole library's notes into one cohesive knowledge-
 * base markdown document. No Node or DOM APIs — fully unit-testable.
 * @module dsh-reader/core/knowledge
 */
import type { ReaderReadStatus } from './types.ts';
/** The directory the generated knowledge-base file lives in. */
export declare const KNOWLEDGE_DIR = "\u77E5\u8BC6\u5E93";
/** A flat library file with its content already read. */
export interface KbRawFile {
    /** rel path relative to the library root. */
    rel: string;
    /** basename (extension included). */
    name: string;
    kind: 'pdf' | 'md';
    /** Reading status of the owning article ('' for non-articles). */
    status: ReaderReadStatus;
    /** Text content ('' when the file could not be read). */
    content: string;
}
/** One markdown note belonging to an article. */
export interface KbNote {
    name: string;
    content: string;
}
/** One article with its notes, plus its reading status. */
export interface KbArticle {
    rel: string;
    title: string;
    status: ReaderReadStatus;
    notes: KbNote[];
}
/** The collection shape the knowledge-base panel renders. */
export interface KbCollection {
    articles: KbArticle[];
}
/** Which statuses count as "read" for the KB ask mode. */
export declare function isReadStatus(status: ReaderReadStatus | undefined | null): boolean;
/** Whether a name is a grouped sidecar note (summary/annotations/review). */
export declare function isGroupedNote(name: string): boolean;
/**
 * Pair every file into articles + their notes. Articles (PDFs) with at least
 * one grouped note become entries; unlinked notes are omitted. Sidecars match
 * `<base>.summary.md` / `<base>.annotations.md` in the article's own directory,
 * plus a same-directory `评价.md`.
 */
export declare function groupKbArticles(files: readonly KbRawFile[]): KbArticle[];
/** Assemble every article's notes into one knowledge-base markdown document. */
export declare function assembleKnowledgeBaseMarkdown(articles: readonly KbArticle[], title?: string): string;
/** Count aggregated articles / notes (for UI labels). */
export declare function kbStats(articles: readonly KbArticle[]): {
    articles: number;
    notes: number;
    read: number;
};
//# sourceMappingURL=knowledge.d.ts.map