/**
 * Standalone reader server — the reader with no dsh around it.
 *
 * It serves the very same `/dsh-reader/*` surface the dsh plugin does (one
 * handler, one set of services, see `host/services.ts`) on its own port, which
 * is what lets any other harness drive the reader over plain HTTP: list the
 * library, read a PDF's text, annotate it, search it, ask a model about it.
 *
 * Two deliberate defaults:
 *   - it binds loopback only, because the reader can write to your PDFs;
 *   - an empty `roots` list serves nothing, because the gate denies every path
 *     when it has no root to allow. Opening a library is an explicit act.
 *
 * @module dsh-reader/server
 */
import { type ReaderServices } from '../host/services.ts';
import { type ReaderConfig } from './config.ts';
/** A running reader server. */
export interface ReaderServer {
    /** The configuration it started with. */
    config: ReaderConfig;
    /** Base URL, e.g. `http://127.0.0.1:3847` (the API lives under `/dsh-reader`). */
    url: string;
    /** The wired services (job registries are reachable here). */
    services: ReaderServices;
    /** Stop listening. */
    close(): Promise<void>;
}
/**
 * Start the reader on its own port.
 * @param config - resolved configuration; defaults to loading the config file.
 * @returns the running server (resolve after the port is actually bound).
 */
export declare function startReaderServer(config?: ReaderConfig): Promise<ReaderServer>;
//# sourceMappingURL=index.d.ts.map