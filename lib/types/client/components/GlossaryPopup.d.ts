/**
 * Glossary popup: opened from the in-page selection toolbar ("术语"). It looks
 * the selected text up in the workspace-wide glossary, shows any matching
 * entries, and lets you add the selection as a new term (definition typed or
 * AI-generated via the new 'define' ask mode). Cross-article: one table per
 * workspace, so the same concept is defined once and reused everywhere.
 * @module dsh-reader/client/components/GlossaryPopup
 */
export interface GlossaryPopupProps {
    root: string;
    /** The selected text used as the lookup / new-term seed. */
    selection: string;
    onClose: () => void;
}
/** Small glossary popup anchored over the selection. */
export declare function GlossaryPopup({ root, selection, onClose }: GlossaryPopupProps): JSX.Element;
//# sourceMappingURL=GlossaryPopup.d.ts.map