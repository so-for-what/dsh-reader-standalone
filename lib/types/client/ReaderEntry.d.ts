/**
 * Reader entry in the sidebar foot, registered into the shell's
 * `sidebar.footer.action` seat — the same seat model-vitals uses, so the shell
 * owns the row chrome and the wide/rail switch instead of a DOM-injected row
 * healing itself through a MutationObserver.
 * @module dsh-reader/client/ReaderEntry
 */
import type { OpenController } from './store.ts';
/** Owner props of the footer-action seat. */
export interface ReaderEntryProps {
    /** Whether the sidebar renders wide content (false = 56px rail, icon only). */
    wide: boolean;
}
/**
 * Render the reader entry row.
 * @param props - the open controller plus the shell's column state.
 * @returns the entry button.
 */
export declare function ReaderEntry({ controller, wide }: {
    controller: OpenController;
} & ReaderEntryProps): React.JSX.Element;
//# sourceMappingURL=ReaderEntry.d.ts.map