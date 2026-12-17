/**
 * AI panel layout-mode helpers (pure): the AI sidebar can live as a centered
 * modal dialog or as a right-side drawer with an inline collapse handle.
 * The preference is remembered per browser so the reading flow the user
 * picked survives reloads; helpers are pure and testable without a DOM.
 * @module dsh-reader/client/ai-sidebar-mode
 */
/** The two layout modes of the AI panel. */
export type AiPanelMode = 'dialog' | 'drawer';
/** The modes a user can cycle through (drawer first: it is the recommended default). */
export declare const AI_PANEL_MODES: readonly AiPanelMode[];
/** Next mode after `current` in the cycle (wraps around). */
export declare function nextPanelMode(current: AiPanelMode): AiPanelMode;
/** The label locale key shown on the mode-toggle button. */
export declare function panelModeLabelKey(mode: AiPanelMode): 'ai.panelDrawer' | 'ai.panelDialog';
/**
 * Read the stored drawer-open preference ('1' = expanded). A missing value
 * means "expanded on desktop widths"; narrow windows default collapsed.
 */
export declare function readDrawerOpen(raw: string | null, fallback: boolean): boolean;
/** Resolve the collapsed-rail width for a given viewport width. */
export declare function railWidthFor(viewport: number): number;
/** Resolve the drawer width for a given viewport width. */
export declare function drawerWidthFor(viewport: number): number;
/** The minimum stage width below which the auto-open (drawer mode) is skipped. */
export declare const AUTO_OPEN_MIN_VIEWPORT = 760;
/** Default width of the drawer on desktop viewports (before clamping). */
export declare const DRAWER_DEFAULT_WIDTH = 460;
//# sourceMappingURL=ai-sidebar-mode.d.ts.map