/**
 * References extraction service: pulls the tail of a library PDF's text layer
 * (references live at the end), locates the References/Bibliography section,
 * and parses numbered entries into best-effort fields (title / authors / year /
 * venue). When no standard heading is found (scanned / oddly structured PDFs)
 * it falls back to the first numbered-entry line as the slice point. Entries
 * that carry an arXiv id can also be downloaded straight into library/tmp/.
 *
 * Parsing heuristics are pure (core/references.ts); this service only does
 * the workspace-gated pdf.js extraction + the tmp download.
 * @module dsh-reader/host/references
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { arxivIdIn, findReferenceLikeStart, findReferencesStart, parseReferenceEntry, splitReferenceEntries, } from "../core/references.js";
import { LIBRARY_DIR_NAME } from "./library.js";
import { describeFetchError } from "./net.js";
import { loadPdfJs } from "./text.js";
import { isPathInside } from "./gate.js";
import { readPdfTextCache, trimPdfTextCache, writePdfTextCache } from "./pdf-text-cache.js";
const fail = (code, message) => ({ ok: false, error: { code, message } });
const ok = (value) => ({ ok: true, value });
/** Initial how-many tail pages we pull to look for the reference list. */
const TAIL_PAGES = 12;
/** When the scanned tail finds at least this many entries, the list probably
 *  continues past our window — expand the scan further forward (a 453-entry
 *  survey's list starts a third of the way into the PDF, far outside a fixed
 *  12-page tail). */
const EXPAND_THRESHOLD = 30;
/** How many extra pages each expansion step adds. */
const EXPAND_STEP = 12;
/** Join pdf.js text items into plain text (EOL → newline). */
function joinTextItems(items) {
    let out = '';
    for (const item of items) {
        out += item.str;
        out += item.hasEOL === true ? '\n' : ' ';
    }
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
/**
 * Workspace-gated references extraction + per-entry tmp download for one
 * library PDF.
 */
export class ReferencesService {
    library;
    gate;
    constructor(library, gate) {
        this.library = library;
        this.gate = gate;
    }
    /** Extract a PDF's reference list (gated, tail pages only, disk-cached). */
    async extract(cwd, pdf) {
        const read = await this.library.readFile(cwd, pdf);
        if (!read.ok)
            return fail(read.error.code, read.error.message);
        // The citation graph calls this once per library PDF, so an un-cached
        // extraction re-parses the whole library on every panel open (measured
        // 3.4-15.4 s for 13 papers). The parsed list depends only on the file
        // bytes, so fingerprint it and serve repeats from disk. A miss, a stale
        // fingerprint and an unavailable cache all fall through to a real parse.
        const fingerprint = await this.fingerprintOf(cwd, pdf);
        if (fingerprint !== null) {
            const cached = await readPdfTextCache(cwd, pdf, fingerprint.mtimeMs, fingerprint.size);
            if (cached !== undefined)
                return ok(cached);
        }
        let doc;
        try {
            const pdfjs = await loadPdfJs();
            doc = await pdfjs.getDocument({ data: read.value.data, cMapPacked: true }).promise;
        }
        catch {
            return fail('internal', 'pdf text extraction failed');
        }
        try {
            // Adaptive tail scan: start from a fixed tail window and, when the list
            // still looks "full" (≥ EXPAND_THRESHOLD entries) or no reference-like
            // start was found, pull in another EXPAND_STEP pages before it — repeat
            // until the entry count stops growing or we reach page 1. This is what
            // lets a 453-entry survey (whose list begins a third into the PDF)
            // surface all entries instead of only the last dozen pages' worth.
            let lastPage = doc.numPages;
            let first = Math.max(1, lastPage - TAIL_PAGES + 1);
            let best = null;
            while (true) {
                const pages = [];
                for (let page = first; page <= lastPage; page += 1) {
                    try {
                        const pdfPage = await doc.getPage(page);
                        const content = await pdfPage.getTextContent();
                        pages.push(joinTextItems(content.items));
                    }
                    catch {
                        pages.push('');
                    }
                }
                const full = pages.join('\n');
                let at = findReferencesStart(full);
                let found = at >= 0 ? 'heading' : 'none';
                if (at < 0) {
                    const like = findReferenceLikeStart(full);
                    if (like >= 0) {
                        at = like;
                        found = 'like';
                    }
                }
                const segment = at >= 0 ? full.slice(at) : '';
                const rawEntries = splitReferenceEntries(segment);
                const entries = rawEntries.map((raw, index) => parseReferenceEntry(raw, index + 1));
                best = { section: segment, entries, found };
                // Keep going while expanding can still find more, in two independent
                // situations (the comment above always promised both — only the first
                // was implemented, which silently dropped every list that sits earlier
                // than the tail window):
                //   a) the window already looks full (≥ EXPAND_THRESHOLD), so the list
                //      probably continues before it;
                //   b) nothing reference-like was found at all (`at < 0`) — the real
                //      list may simply live earlier than the tail window. Real case: a
                //      29-page paper whose References start on page 8, i.e. eleven pages
                //      before the default 12-page tail, came back with zero entries and
                //      therefore zero citation edges.
                const nextFirst = first - EXPAND_STEP;
                const canGrow = nextFirst >= 1 && nextFirst < first
                    && (entries.length >= EXPAND_THRESHOLD || at < 0);
                if (!canGrow)
                    break;
                first = nextFirst;
            }
            if (best !== null && fingerprint !== null) {
                await writePdfTextCache(cwd, pdf, fingerprint.mtimeMs, fingerprint.size, best);
                void trimPdfTextCache();
            }
            return ok(best);
        }
        finally {
            void doc.destroy().catch(() => { });
        }
    }
    /**
     * Current (mtimeMs, size) of one library PDF, or null when it cannot be
     * stat'ed. A null fingerprint just disables the cache for this call — an
     * un-cacheable extraction still has to work.
     */
    async fingerprintOf(cwd, pdf) {
        try {
            const verdict = this.gate === undefined ? null : await this.gate(cwd);
            const base = verdict !== null && verdict.ok ? verdict.canonical : cwd;
            const stat = await fs.stat(path.join(base, LIBRARY_DIR_NAME, pdf));
            return { mtimeMs: stat.mtimeMs, size: stat.size };
        }
        catch {
            return null;
        }
    }
    /**
     * Download one reference's PDF into library/tmp/ when its entry carries an
     * arXiv id (the only case we can fetch by id with no external API). Safe:
     * gate-checked, path-escape-checked, PDF-magic-verified, tmp/-scoped —
     * same convention as the find-papers downloads.
     */
    async downloadOne(cwd, entry) {
        const id = arxivIdIn(entry.raw);
        if (id === '') {
            return ok({ index: entry.index, downloadedPath: null, skippedReason: 'no-arxiv-id' });
        }
        if (this.gate === undefined) {
            return fail('internal', 'references downloader is not workspace-gated');
        }
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return fail(verdict.error.code, verdict.error.message);
        const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME);
        const tmpDir = path.join(libDir, 'tmp');
        const title = entry.title !== '' ? entry.title : `reference-${entry.index}`;
        const fileName = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || `reference-${entry.index}`}-${id}.pdf`;
        const target = path.join(tmpDir, fileName);
        const rel = `tmp/${fileName}`;
        if (!isPathInside(libDir, target)) {
            return ok({ index: entry.index, downloadedPath: null, skippedReason: 'path-escapes-library' });
        }
        try {
            await fs.access(target);
            return ok({ index: entry.index, downloadedPath: rel, skippedReason: null });
        }
        catch {
            // not present — download
        }
        try {
            const pdfUrl = `https://arxiv.org/pdf/${id}`;
            const response = await fetch(pdfUrl, { signal: AbortSignal.timeout(90_000) });
            if (!response.ok)
                return ok({ index: entry.index, downloadedPath: null, skippedReason: `download-failed-${response.status}` });
            const bytes = new Uint8Array(await response.arrayBuffer());
            const head = new TextDecoder().decode(bytes.slice(0, 5));
            if (!head.startsWith('%PDF'))
                return ok({ index: entry.index, downloadedPath: null, skippedReason: 'not-a-pdf' });
            await fs.mkdir(tmpDir, { recursive: true });
            await fs.writeFile(target, bytes);
            return ok({ index: entry.index, downloadedPath: rel, skippedReason: null });
        }
        catch (error) {
            return ok({ index: entry.index, downloadedPath: null, skippedReason: describeFetchError(error, `https://arxiv.org/pdf/${id}`) });
        }
    }
}
