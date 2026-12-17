/**
 * Resolve the workspace the reader should follow out of the client session list.
 *
 * Why this module exists: the session-list snapshot changed shape between DSH
 * versions. Up to `0.1.0-rc.x` it carried a `current` session id; `0.1.7` removed
 * it — the service doc says “view selection remains outside the Controller” — and
 * a plugin that kept reading `current` silently received `undefined`. The reader
 * turned that into an EMPTY root: the library tree stayed blank and every action
 * that needs a workspace (every `/dsh-reader/*` call carries the cwd) failed or
 * disabled itself with no explanation.
 *
 * The fallback is the most recently touched session that has a cwd. In a browser
 * that is the conversation the user is actually in, which is what “current”
 * meant; it is an approximation, so the exact field is still preferred whenever
 * the runtime provides it.
 *
 * Why the workspace filter exists: recency alone is not enough. A session can
 * legitimately live OUTSIDE every registered workspace — a scratch session
 * created in `$HOME` or `/tmp`, a one-off test run — and its `updatedAt`
 * (`max(createdAt, lastPromptAt)`) can still be the newest in the whole list.
 * The plugin would then aim its root at a directory the host gate
 * (`dsh-reader/host/gate.ts`) refuses for every call, and the user gets
 * “path is not inside a registered workspace” instead of a working reader.
 * Restricting the candidates to registered workspace paths keeps the recency
 * heuristic inside the set of roots that can actually be served.
 *
 * Pure over a plain snapshot object, so both shapes are unit-testable without a
 * host.
 * @module dsh-reader/client/session-root
 */
/** The slice of one session row this module needs. */
export interface SessionRootRow {
    cwd?: string;
    updatedAt?: number;
}
/** The session-list snapshot shapes we may receive (old and new DSH). */
export interface SessionRootSnapshot {
    /** Present on older DSH; the explicitly selected session id. */
    current?: unknown;
    byId?: Record<string, SessionRootRow | undefined>;
}
/** The slice of one registered-workspace row this module needs. */
export interface WorkspaceRootRow {
    /** Canonical host directory path (`WorkspaceView.path`). */
    path?: string;
}
/** The slice of the client `workspaces` list snapshot this module needs. */
export interface WorkspaceRootSnapshot {
    items?: readonly WorkspaceRootRow[];
}
/** The slice of the client `workspaces` service this module needs. */
export interface WorkspaceListService {
    list?: {
        getSnapshot(): WorkspaceRootSnapshot;
        subscribe?(listener: () => void): () => void;
    };
}
/**
 * Normalize a path for prefix comparison: forward slashes, no trailing slash,
 * and Windows drive paths folded to lower case (the browser half receives host
 * paths, which may be `C:\…`).
 */
export declare function normalizeRootPath(value: string): string;
/** Prefix check: child lives inside (or equals) root. */
export declare function isRootPathInside(root: string, child: string): boolean;
/**
 * Every registered workspace path carried by the client `workspaces` service.
 *
 * Tolerant by design: the service is read through `ctx.get('workspaces')`, which
 * yields `undefined` while the list is still loading or in a runtime that does
 * not provide it. A missing list must degrade to “no filter”, never to an empty
 * root — an empty root is the very failure this module exists to prevent.
 */
export declare function workspacePathsOf(service: unknown): string[];
/**
 * The workspace cwd the reader should point at, or '' when there is none.
 *
 * Order: the explicitly selected session (old DSH), else the most recently
 * updated session whose cwd can actually be served — a row outside every
 * registered workspace is skipped, because the host gate rejects its path for
 * every request. An empty/absent `workspacePaths` disables the filter, so a
 * caller that cannot read the workspace registry keeps the previous behaviour.
 *
 * @param snapshot - the client session-list snapshot (either DSH shape).
 * @param workspacePaths - registered workspace paths to restrict candidates to.
 */
export declare function resolveRootCwd(snapshot: unknown, workspacePaths?: readonly string[]): string;
//# sourceMappingURL=session-root.d.ts.map