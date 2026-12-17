/**
 * Citation graph service: walks every PDF in the workspace library, extracts
 * each one's reference list (the same ReferencesService the references panel
 * uses), and matches references against the other in-library papers' titles
 * to draw a "who cites whom" graph. No network calls — the data comes straight
 * from the PDF reference text (feature F).
 * @module dsh-reader/host/citations
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildCitationGraph } from "../core/citations.js";
import { LIBRARY_DIR_NAME } from "./library.js";
const fail = (code, message) => ({ ok: false, error: { code, message } });
const ok = (value) => ({ ok: true, value });
/**
 * How many PDFs are parsed at once while building the graph.
 *
 * pdf.js extraction is CPU-bound in this process, so an unbounded fan-out just
 * thrashes; four keeps every core busy on a laptop without starving the event
 * loop that has to keep serving the rest of the UI.
 */
const PARSE_CONCURRENCY = 4;
/** Lowercased extension of a path. */
function extOf(path) {
    const base = path.split('/').pop() ?? path;
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}
/** Basename without extension. */
function titleOf(path) {
    const base = path.split('/').pop() ?? path;
    return base.replace(/\.pdf$/i, '');
}
/**
 * Workspace-gated citation graph.
 */
export class CitationService {
    gate;
    references;
    constructor(gate, references) {
        this.gate = gate;
        this.references = references;
    }
    /** Recursively list every PDF under a library root. */
    async walkPdfs(libDir) {
        const out = [];
        const visit = async (dirAbs, relPrefix) => {
            let dirents = [];
            try {
                dirents = await fs.readdir(dirAbs, { withFileTypes: true });
            }
            catch {
                return;
            }
            for (const dirent of dirents) {
                if (dirent.name.startsWith('.trash'))
                    continue;
                const rel = relPrefix === '' ? dirent.name : `${relPrefix}/${dirent.name}`;
                const abs = path.join(dirAbs, dirent.name);
                if (dirent.isDirectory()) {
                    await visit(abs, rel);
                    continue;
                }
                if (dirent.isFile() && extOf(dirent.name) === 'pdf')
                    out.push(rel);
            }
        };
        await visit(libDir, '');
        return out;
    }
    /** Build the whole-library citation graph (best-effort per PDF). */
    async build(cwd) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return fail(verdict.error.code, verdict.error.message);
        const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME);
        const rels = await this.walkPdfs(libDir);
        // Parse with a bounded pool instead of a serial loop: extraction dominates
        // this call (a serial pass measured 3.4-15.4 s on a 13-paper library).
        // Results are placed by index so the graph keeps the walk's stable order
        // regardless of which PDF finishes first.
        const slots = new Array(rels.length);
        let cursor = 0;
        const worker = async () => {
            while (true) {
                const index = cursor;
                cursor += 1;
                if (index >= rels.length)
                    return;
                const rel = rels[index];
                const paper = { rel, title: titleOf(rel) };
                try {
                    const extracted = await this.references.extract(cwd, rel);
                    if (extracted.ok) {
                        slots[index] = {
                            paper,
                            refs: extracted.value.entries.map((entry) => entry.raw).filter((ref) => ref !== ''),
                        };
                    }
                    else {
                        slots[index] = { paper, refs: [] };
                    }
                }
                catch {
                    slots[index] = { paper, refs: [] };
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(PARSE_CONCURRENCY, rels.length) }, worker));
        const papersWithRefs = slots.filter((slot) => slot !== undefined);
        return ok(buildCitationGraph(papersWithRefs));
    }
}
