/**
 * Root gate for the /dsh-reader routes: canonicalize the requested root and
 * require it to live inside one of the configured roots. The library the reader
 * browses is the `library/` subdirectory of that root, so the gate is the
 * security boundary for every file the reader may list or serve.
 *
 * The gate is deliberately host-neutral: where the root list comes from is the
 * host's business (the dsh adapter reads the profile's registered workspaces;
 * the standalone server reads its own config file). What must never change is
 * the failure direction — a host that cannot enumerate roots denies, it does
 * not degrade to "allow anything".
 *
 * @module dsh-reader/host/gate
 */
import { realpath } from 'node:fs/promises';
/** Normalize a path for prefix comparison (forward slashes, no trailing slash). */
export function normalizeForPrefix(value) {
    const normalized = value.replaceAll('\\', '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
/** Prefix check: child lives inside (or equals) root. */
export function isPathInside(root, child) {
    if (root === '' || child === '')
        return false;
    const normRoot = normalizeForPrefix(root);
    const normChild = normalizeForPrefix(child);
    if (normChild === normRoot)
        return true;
    return normChild.startsWith(`${normRoot}/`);
}
/**
 * Production gate: canonicalize the requested root and require it to be one of
 * the configured roots (or a subdirectory of one).
 * @param roots - supplies the allowed roots; re-read per request so a host can
 *   change its list without rebuilding the services.
 * @returns the gate.
 */
export function createRootGate(roots) {
    return async (cwd) => {
        if (typeof cwd !== 'string' || cwd === '') {
            return { ok: false, error: { code: 'workspace-unknown', message: 'empty root' } };
        }
        let canonical;
        try {
            canonical = await realpath(cwd);
        }
        catch {
            return { ok: false, error: { code: 'workspace-unknown', message: 'path does not resolve on disk' } };
        }
        let allowed;
        try {
            allowed = await roots();
        }
        catch {
            // Fail closed: a host that cannot enumerate its roots denies every path
            // rather than accidentally serving the whole filesystem.
            allowed = [];
        }
        for (const root of allowed) {
            if (isPathInside(root, canonical)) {
                return { ok: true, canonical };
            }
        }
        return { ok: false, error: { code: 'workspace-unknown', message: 'path is not inside a configured root' } };
    };
}
