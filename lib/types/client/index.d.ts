/**
 * Browser-half entry for the dsh-reader plugin — runs inside the dsh web GUI.
 *
 * Registers the dsh-reader locale dictionaries, binds the library store to
 * the active session's cwd, and mounts three surfaces: the sidebar-foot entry
 * (the shell's `sidebar.footer.action` seat), the Tools-panel card, and the
 * floating reader view. The two entries used to be a DOM-injected row healing
 * itself through a MutationObserver; they are slot registrations now, so the
 * shell owns the row chrome, the rail/wide switch and the ordering.
 *
 * Export discipline: the /client surface carries what cordis loading needs
 * plus types only; all value exports stay internal.
 * @module dsh-reader/client
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client';
import { type ReaderLocaleKey } from './locales.ts';
declare module '@deepseek-ai/dsh-client-ui-slots' {
    interface LocaleNamespaceMap {
        /** Reader surface copy. */
        'dsh-reader': ReaderLocaleKey;
    }
}
/**
 * Required services: sessions for the workspace cwd, workspaces for the set of
 * roots the host gate will actually serve, locale for copy, slots for the
 * entries.
 */
export declare const inject: string[];
/** Apply the browser half. */
export declare function apply(ctx: ClientContext): void;
//# sourceMappingURL=index.d.ts.map