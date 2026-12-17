/**
 * Glossary panel: browse / search / edit the workspace-wide term→definition
 * table. Terms are normalized so the same concept lives in one entry; aliases
 * support alternative spellings. Export copies the whole glossary as
 * markdown. Backed by the gated /dsh-reader/glossary routes (feature D).
 * @module dsh-reader/client/components/GlossaryPanel
 */
import type { LibraryStore } from '../store.ts';
export interface GlossaryPanelProps {
    store: LibraryStore;
    onClose: () => void;
}
/** Full glossary browsing/editing panel. */
export declare function GlossaryPanel({ store, onClose }: GlossaryPanelProps): JSX.Element;
//# sourceMappingURL=GlossaryPanel.d.ts.map