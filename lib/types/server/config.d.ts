/**
 * Configuration for the standalone reader server.
 *
 * One JSON file (`~/.dsh-reader/config.json` by default) is the whole contract:
 * which roots the reader may browse, which models it may call, where its state
 * lives, and where it listens. Everything has a working default except `roots`
 * — and an empty root list is a *closed* reader, not an open one, because the
 * gate denies every path when it has no roots to allow.
 *
 * @module dsh-reader/server/config
 */
import type { OpenAiChannelModel } from '../host/openai-channel.ts';
/** Interface the server binds by default (loopback only). */
export declare const DEFAULT_HOST = "127.0.0.1";
/** Port the server binds by default. */
export declare const DEFAULT_PORT = 3847;
/** The reader's resolved configuration. */
export interface ReaderConfig {
    /** Interface to bind. */
    host: string;
    /** Port to bind. */
    port: number;
    /** Roots the reader may browse; a library is `<root>/library`. */
    roots: readonly string[];
    /** Directory holding the reader's state (progress, glossary, chat, index). */
    storageDir: string;
    /** Model routes the AI features may call. */
    models: readonly OpenAiChannelModel[];
}
/** Raised for a config file that exists but cannot be used. */
export declare class ReaderConfigError extends Error {
}
/** Where the config file lives unless `DSH_READER_CONFIG` says otherwise. */
export declare function defaultConfigPath(): string;
/**
 * Load the reader's configuration.
 * @param explicitPath - config file to read; defaults to `DSH_READER_CONFIG` or
 *   `~/.dsh-reader/config.json`.
 * @returns the resolved config. A missing file yields the defaults; a file that
 *   exists but is malformed throws rather than silently running misconfigured.
 */
export declare function loadReaderConfig(explicitPath?: string): ReaderConfig;
/**
 * Render a starter config file (roots left empty on purpose).
 * @returns pretty-printed JSON ending in a newline.
 */
export declare function renderConfigTemplate(): string;
//# sourceMappingURL=config.d.ts.map