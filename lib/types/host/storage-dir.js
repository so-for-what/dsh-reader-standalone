/**
 * Where reader state lives: reading progress, glossary, chat threads, reading
 * time, the search index cache, and the background-job registries.
 *
 * One resolver instead of eight copies of `~/.dsh/storages/dsh-reader`. The
 * default deliberately keeps the historical location, so a dsh-hosted reader
 * and a standalone server read the *same* state — no migration, no split
 * brain — while `DSH_READER_STORAGE_DIR` lets a host point the reader at its
 * own directory instead.
 *
 * @module dsh-reader/host/storage-dir
 */
import os from 'node:os';
import path from 'node:path';
/** Environment variable overriding the reader's state directory. */
export const READER_STORAGE_DIR_ENV = 'DSH_READER_STORAGE_DIR';
/**
 * The reader's state directory.
 * @returns the `DSH_READER_STORAGE_DIR` override when set and non-empty,
 *   otherwise the historical `~/.dsh/storages/dsh-reader`.
 */
export function defaultReaderStorageDir() {
    const override = process.env[READER_STORAGE_DIR_ENV];
    if (override !== undefined && override !== '')
        return override;
    return path.join(os.homedir(), '.dsh', 'storages', 'dsh-reader');
}
