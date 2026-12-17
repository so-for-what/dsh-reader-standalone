/**
 * Shared atomic JSON persistence for the reader's small per-workspace state
 * files (progress / readtime / glossary / chats / …).
 *
 * Why this exists: a bare `fs.writeFile` can leave a half-written file when the
 * process dies mid-write (or when the disk fills), and two concurrent updates
 * read-modify-write on the same file can drop each other's changes. Both are
 * silent — the next load just reads an empty store or loses a patch. Annotate
 * has done temp-file + rename since the beginning; the small JSON stores did
 * not. `writeJsonFile` gives them the same guarantee, and the optional
 * `mutation` helper serialises read-modify-write cycles per file so two
 * in-flight updates cannot interleave.
 * @module dsh-reader/host/atomic
 */
/** Atomically replace `file` with `bytes` (temp file in the same dir + rename). */
export declare function atomicWrite(file: string, bytes: Uint8Array): Promise<void>;
/** Atomically write JSON (UTF-8) to a state file, creating parent dirs. */
export declare function writeJsonFile(file: string, value: unknown): Promise<void>;
/** Best-effort read of one JSON state file (null when missing or corrupt). */
export declare function readJsonFile(file: string): Promise<unknown>;
/** Run `mutate` against the file's current content, serialised per file. */
export declare function serializeWrite<T>(file: string, mutate: () => Promise<T>): Promise<T>;
//# sourceMappingURL=atomic.d.ts.map