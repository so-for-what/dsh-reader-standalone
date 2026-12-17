/**
 * Library filesystem service: the workspace-gated directory listing and PDF
 * byte serving behind /dsh-reader. The browsable area is the `library/`
 * subdirectory of the requesting workspace cwd — never arbitrary host paths.
 * @module dsh-reader/host/library
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isPathInside } from "./gate.js";
/** Subdirectory of a workspace that the reader browses. */
export const LIBRARY_DIR_NAME = 'library';
/** Extensions the reader can serve as document bytes. */
const READABLE_EXT = new Set(['pdf', 'md']);
/** MIME type for a readable extension (md + others stay text-plain). */
function mimeOf(ext) {
    if (ext === 'pdf')
        return 'application/pdf';
    return 'text/markdown; charset=utf-8';
}
const fail = (code, message) => ({ ok: false, error: { code, message } });
const ok = (value) => ({ ok: true, value });
/** Lowercase extension of a path, without the dot ('' when none). */
function extOf(value) {
    const base = value.split('/').pop() ?? value;
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}
/**
 * Workspace-gated library access.
 */
export class LibraryService {
    gate;
    constructor(gate) {
        this.gate = gate;
    }
    /** Canonical library root for a workspace cwd (joins `library/`). */
    libraryRoot(canonicalCwd) {
        return path.join(canonicalCwd, LIBRARY_DIR_NAME);
    }
    /** Resolve a rel path inside the library root, rejecting escapes. */
    resolveInside(libDir, rel) {
        const target = rel === '' ? libDir : path.resolve(libDir, rel);
        if (!isPathInside(libDir, target)) {
            return { error: { code: 'path-outside-root', message: 'path escapes the library root' } };
        }
        return { target };
    }
    /** List one directory (rel path; '' = library root). */
    async list(cwd, rel = '') {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return fail(verdict.error.code, verdict.error.message);
        const libDir = this.libraryRoot(verdict.canonical);
        const resolved = this.resolveInside(libDir, rel);
        if ('error' in resolved)
            return fail(resolved.error.code, resolved.error.message);
        let entries = [];
        try {
            const dirents = await fs.readdir(resolved.target, { withFileTypes: true });
            for (const dirent of dirents) {
                if (dirent.isDirectory()) {
                    entries.push({ name: dirent.name, path: rel === '' ? dirent.name : `${rel}/${dirent.name}`, kind: 'dir' });
                    continue;
                }
                if (!dirent.isFile())
                    continue;
                const ext = extOf(dirent.name);
                if (!READABLE_EXT.has(ext))
                    continue;
                try {
                    const stat = await fs.stat(path.join(resolved.target, dirent.name));
                    entries.push({
                        name: dirent.name,
                        path: rel === '' ? dirent.name : `${rel}/${dirent.name}`,
                        kind: 'file',
                        size: stat.size,
                        mtimeMs: stat.mtimeMs,
                    });
                }
                catch {
                    // A file that vanished between readdir and stat is skipped.
                }
            }
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                return ok({ root: libDir, missing: rel === '', entries: [] });
            }
            return fail('not-found', 'library directory unreadable');
        }
        entries.sort((a, b) => {
            if (a.kind !== b.kind)
                return a.kind === 'dir' ? -1 : 1;
            return a.name.localeCompare(b.name);
        });
        return ok({ root: libDir, missing: false, entries });
    }
    /**
     * Gate + resolve + extension check, shared by `readFile` and `openFile`.
     * Stops at `stat`, so a caller that only needs the size never reads the body.
     */
    async resolveReadable(cwd, rel) {
        const verdict = await this.gate(cwd);
        if (!verdict.ok)
            return fail(verdict.error.code, verdict.error.message);
        const libDir = this.libraryRoot(verdict.canonical);
        const resolved = this.resolveInside(libDir, rel);
        if ('error' in resolved)
            return fail(resolved.error.code, resolved.error.message);
        const ext = extOf(rel);
        if (!READABLE_EXT.has(ext))
            return fail('unsupported-type', 'only pdf and markdown files can be opened');
        try {
            const stat = await fs.stat(resolved.target);
            if (stat.isDirectory())
                return fail('is-directory', 'path is a directory');
            return ok({ target: resolved.target, ext, size: stat.size, mtimeMs: stat.mtimeMs });
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return fail('not-found', 'file does not exist');
            return fail('internal', 'file read failed');
        }
    }
    /** Read one PDF's bytes (rel path relative to the library root). */
    async readFile(cwd, rel) {
        const resolved = await this.resolveReadable(cwd, rel);
        if (!resolved.ok)
            return resolved;
        const { target, ext, size } = resolved.value;
        try {
            const buffer = await fs.readFile(target);
            const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
            return ok({ data, mime: mimeOf(ext), size, text: ext === 'md' ? buffer.toString('utf8') : undefined });
        }
        catch {
            return fail('internal', 'file read failed');
        }
    }
    /**
     * Open one library file **without reading it**, for ranged byte serving.
     *
     * Why this exists next to `readFile`: a 30 MB paper streamed through a slow
     * link must not be read into memory once per range request. Handing back the
     * resolved path lets the route stream exactly the bytes asked for (PDF.js
     * fetches the xref table plus the pages it is about to show — typically a
     * few hundred KB instead of the whole file).
     *
     * The gate has already run, so the returned path is safe to open.
     *
     * @param cwd - workspace cwd (gated).
     * @param rel - library-relative path.
     * @returns the resolved path alongside what a byte response needs.
     */
    async openFile(cwd, rel) {
        const resolved = await this.resolveReadable(cwd, rel);
        if (!resolved.ok)
            return resolved;
        const { target, ext, size, mtimeMs } = resolved.value;
        return ok({ path: target, size, mtimeMs, mime: mimeOf(ext) });
    }
}
