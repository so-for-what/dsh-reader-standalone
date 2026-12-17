/**
 * AI panel layout-mode helpers (pure): the AI sidebar can live as a centered
 * modal dialog or as a right-side drawer with an inline collapse handle.
 * The preference is remembered per browser so the reading flow the user
 * picked survives reloads; helpers are pure and testable without a DOM.
 * @module dsh-reader/client/ai-sidebar-mode
 */

/** The two layout modes of the AI panel. */
export type AiPanelMode = 'dialog' | 'drawer'

/** The modes a user can cycle through (drawer first: it is the recommended default). */
export const AI_PANEL_MODES: readonly AiPanelMode[] = ['drawer', 'dialog']

/** Next mode after `current` in the cycle (wraps around). */
export function nextPanelMode(current: AiPanelMode): AiPanelMode {
  const index = AI_PANEL_MODES.indexOf(current)
  return AI_PANEL_MODES[(index + 1) % AI_PANEL_MODES.length] ?? 'drawer'
}

/** The label locale key shown on the mode-toggle button. */
export function panelModeLabelKey(mode: AiPanelMode): 'ai.panelDrawer' | 'ai.panelDialog' {
  return mode === 'drawer' ? 'ai.panelDrawer' : 'ai.panelDialog'
}

/**
 * Read the stored drawer-open preference ('1' = expanded). A missing value
 * means "expanded on desktop widths"; narrow windows default collapsed.
 */
export function readDrawerOpen(raw: string | null, fallback: boolean): boolean {
  if (raw === '1') return true
  if (raw === '0') return false
  return fallback
}

/** Resolve the collapsed-rail width for a given viewport width. */
export function railWidthFor(viewport: number): number {
  return viewport <= 900 ? 30 : 34
}

/** Resolve the drawer width for a given viewport width. */
export function drawerWidthFor(viewport: number): number {
  if (viewport <= 900) return Math.min(480, Math.round(viewport * 0.9))
  if (viewport <= 1400) return Math.min(520, Math.round(viewport * 0.42))
  return Math.min(560, Math.round(viewport * 0.36))
}

/** The minimum stage width below which the auto-open (drawer mode) is skipped. */
export const AUTO_OPEN_MIN_VIEWPORT = 760

/** Default width of the drawer on desktop viewports (before clamping). */
export const DRAWER_DEFAULT_WIDTH = 460
