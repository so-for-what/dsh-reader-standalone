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
/** Recursively list every file in the library (dirs walked, files kept). */
export async function collectLibraryFiles(api, cwd, rel) {
    const result = await api.list(cwd, rel);
    if (!result.ok)
        return [];
    const entries = result.value?.entries ?? [];
    const out = [];
    for (const entry of entries) {
        if (entry.kind === 'dir')
            out.push(...(await collectLibraryFiles(api, cwd, entry.path)));
        else
            out.push({ rel: entry.path, name: entry.name });
    }
    return out;
}
/** The directory part of a rel path ('' at the library root). */
function dirOf(rel) {
    const index = rel.lastIndexOf('/');
    return index > 0 ? rel.slice(0, index) : '';
}
/** Basename without a .pdf / .md extension (the pairing key). */
function baseOf(name) {
    return name.replace(/\.(pdf|md)$/i, '');
}
/**
 * The article base a sidecar note pairs with, or null when the name is not a
 * `<base>.summary.md` / `<base>.annotations.md` sidecar.
 */
function noteKeyOf(name) {
    let match = /^(.+)\.summary\.md$/i.exec(name);
    if (match !== null)
        return match[1];
    match = /^(.+)\.annotations\.md$/i.exec(name);
    if (match !== null)
        return match[1];
    return null;
}
const isReview = (name) => name.toLowerCase() === '评价.md';
/**
 * Group every library file's notes under their article, orphans last.
 * Articles without any note are omitted so the panel stays focused on
 * “notes you have”.
 */
export function groupNotesByArticle(files) {
    const pdfs = files.filter((f) => /\.pdf$/i.test(f.name));
    const mds = files.filter((f) => /\.md$/i.test(f.name));
    const used = new Set();
    const groups = pdfs
        .map((article) => {
        const adir = dirOf(article.rel);
        const abase = baseOf(article.name);
        const notes = mds
            .filter((note) => {
            if (dirOf(note.rel) !== adir)
                return false;
            const key = noteKeyOf(note.name);
            if (key !== null)
                return key === abase;
            return isReview(note.name);
        })
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const note of notes)
            used.add(note.rel);
        return { article, notes };
    })
        .filter((group) => group.notes.length > 0)
        .sort((a, b) => a.article.rel.localeCompare(b.article.rel));
    const orphans = mds
        .filter((note) => !used.has(note.rel))
        .sort((a, b) => a.rel.localeCompare(b.rel));
    return { groups, orphans };
}
