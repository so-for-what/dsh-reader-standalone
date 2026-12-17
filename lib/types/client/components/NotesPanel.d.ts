/**
 * Notes panel: only the explicit comment annotations (批注) of the current
 * PDF. Highlights and underlines live on the page itself and are toggled by
 * re-selecting the text, so they never appear in this list.
 * @module dsh-reader/client/components/NotesPanel
 */
import type { LibraryStore } from '../store.ts';
export interface NotesPanelProps {
    store: LibraryStore;
}
/** The current PDF's comment list (no highlight/underline rows), collapsible. */
export declare function NotesPanel({ store }: NotesPanelProps): JSX.Element;
//# sourceMappingURL=NotesPanel.d.ts.map