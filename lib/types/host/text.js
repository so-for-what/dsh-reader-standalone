/**
 * Full-text extraction for the reader's AI sidebar. The browser renders the
 * current page with pdf.js but must not be responsible for pulling whole
 * documents / page ranges into memory to feed the model — the host does that
 * with the same pdf.js library (legacy node build), gated exactly like the
 * other /dsh-reader routes. `getTextContent` extracts the embedded text layer
 * and does not depend on standard-font data, so most PDFs work out of the box.
 * @module dsh-reader/host/text
 */
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const fail = (code, message) => ({ ok: false, error: { code, message } });
const ok = (value) => ({ ok: true, value });
/** Join pdf.js text items into readable plain text (EOL → newline). */
function joinTextItems(items) {
    let out = '';
    for (const item of items) {
        out += item.str;
        out += item.hasEOL === true ? '\n' : ' ';
    }
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
/** Lazily resolve the pdf.js legacy node build (bundled absent, resolved at runtime). */
let pdfModulePromise = null;
export function loadPdfJs() {
    if (pdfModulePromise === null) {
        const require = createRequire(import.meta.url);
        const modulePath = require.resolve('pdfjs-dist/legacy/build/pdf.mjs');
        pdfModulePromise = import(__rewriteRelativeImportExtension(pathToFileURL(modulePath).href));
    }
    return pdfModulePromise;
}
/**
 * Workspace-gated full-text extraction for one library PDF.
 */
export class TextService {
    library;
    constructor(library) {
        this.library = library;
    }
    /** Extract a 1-based inclusive page range (from ≤ to). */
    async extract(cwd, pdf, from, to) {
        const read = await this.library.readFile(cwd, pdf);
        if (!read.ok)
            return fail(read.error.code, read.error.message);
        if (from < 1 || to < from)
            return fail('internal', 'invalid page range');
        let doc;
        try {
            const pdfjs = await loadPdfJs();
            doc = await pdfjs.getDocument({ data: read.value.data, cMapPacked: true }).promise;
        }
        catch (error) {
            return fail('internal', 'pdf text extraction failed');
        }
        try {
            const last = Math.min(to, doc.numPages);
            const blocks = [];
            for (let page = from; page <= last; page += 1) {
                try {
                    const pdfPage = await doc.getPage(page);
                    const content = await pdfPage.getTextContent();
                    const items = content.items;
                    blocks.push(`--- Page ${page} ---\n${joinTextItems(items)}`);
                }
                catch {
                    // A page that fails extraction is skipped; the rest still answers.
                    blocks.push(`--- Page ${page} ---`);
                }
            }
            return ok({ totalPages: doc.numPages, text: blocks.join('\n\n') });
        }
        finally {
            void doc.destroy().catch(() => { });
        }
    }
}
/** Extract a 1-based inclusive page range (from ≤ to). **/
