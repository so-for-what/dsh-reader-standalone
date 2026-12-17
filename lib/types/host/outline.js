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
import { extractOutline } from "../core/outline.js";
import { loadPdfJs } from "./text.js";
const fail = (code, message) => ({ ok: false, error: { code, message } });
const ok = (value) => ({ ok: true, value });
/** Font ids in pdf.js look like "g_d3_f5"; the face is the trailing part. */
function faceKey(font) {
    return font.replace(/^g_d\d+_/, '');
}
/** Convert one pdf.js text item into the neutral shape the heuristics consume. */
function toOutlineItem(item) {
    const transform = item.transform ?? [];
    // A vertical scale of 0 means the text is drawn with a degenerate matrix and
    // carries no usable size; fall back to pdf.js's measured `height`.
    const scale = Math.abs(transform[3] ?? 0);
    const size = Math.round((scale > 0 ? scale : (item.height ?? 0)) * 4) / 4;
    return {
        str: item.str ?? '',
        x: transform[4] ?? 0,
        y: transform[5] ?? 0,
        width: item.width ?? 0,
        size,
        font: faceKey(item.fontName ?? ''),
    };
}
/**
 * Outline service: workspace-gated auto-outline extraction.
 */
export class OutlineService {
    library;
    constructor(library) {
        this.library = library;
    }
    /** Heuristically extract section headings for one library PDF. */
    async auto(cwd, pdf) {
        const read = await this.library.readFile(cwd, pdf);
        if (!read.ok)
            return fail(read.error.code, read.error.message);
        let doc;
        try {
            const pdfjs = await loadPdfJs();
            doc = await pdfjs.getDocument({ data: read.value.data, cMapPacked: true }).promise;
        }
        catch {
            return fail('internal', 'pdf outline extraction failed');
        }
        try {
            const pages = [];
            for (let page = 1; page <= doc.numPages; page += 1) {
                try {
                    const pageProxy = await doc.getPage(page);
                    const viewport = pageProxy.getViewport({ scale: 1 });
                    const content = await pageProxy.getTextContent();
                    const items = content.items.map(toOutlineItem);
                    pages.push({ width: viewport.width, height: viewport.height, items });
                }
                catch {
                    // A page that fails extraction is skipped; the rest still answers.
                    pages.push({ width: 0, height: 0, items: [] });
                }
            }
            return ok({ rows: extractOutline(pages) });
        }
        finally {
            void doc.destroy().catch(() => { });
        }
    }
}
