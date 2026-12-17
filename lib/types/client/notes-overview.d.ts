/**
 * Notes-by-article overview: pure client-side aggregation that groups every
 * markdown note in the library under the article (PDF) it belongs to. The
 * pairing rules follow the reader's own naming conventions — a PDF
 * `正式/<Article>/<Article>.pdf` is linked with:
 *
 *   - `<Article>.summary.md` and `<Article>.annotations.md` in the same dir,
 *   - a same-dir `评价.md` review file,
 *
 * any other markdown (a standalone note, a reading list, …) becomes an
 * "orphan" listed below the groups. No host round trip is needed beyond the
 * recursive library listing.
 * @module dsh-reader/client/notes-overview
 */
/** One library file as seen by the overview (rel path + display name). */
export interface OverviewFile {
    rel: string;
    name: string;
}
/** Recursively list every file in the library (dirs walked, files kept). */
export declare function collectLibraryFiles(api: {
    list(cwd: string, rel: string): Promise<{
        ok: boolean;
        value?: {
            entries: Array<{
                kind: string;
                name: string;
                path: string;
            }>;
        };
    }>;
}, cwd: string, rel: string): Promise<OverviewFile[]>;
/** One article plus the markdown notes found next to it. */
export interface ArticleNoteGroup {
    article: OverviewFile;
    notes: OverviewFile[];
}
/** The aggregated overview: grouped articles + notes without an article. */
export interface NotesOverview {
    groups: ArticleNoteGroup[];
    orphans: OverviewFile[];
}
/**
 * Group every library file's notes under their article, orphans last.
 * Articles without any note are omitted so the panel stays focused on
 * “notes you have”.
 */
export declare function groupNotesByArticle(files: readonly OverviewFile[]): NotesOverview;
//# sourceMappingURL=notes-overview.d.ts.map