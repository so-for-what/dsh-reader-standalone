/**
 * Library-tree width policy for the reader surface.
 *
 * Same split as the popup dialogs (`use-dialog-size`): the persisted value is
 * the user's INTENT (180–520px, what they dragged out on some window), and the
 * rendered width is that intent clamped into the LIVE viewport. A fixed 520px
 * tree is reasonable on a 1920px window and eats two thirds of an 800px one —
 * and CSS pixels shrink as display scaling grows, so the same stored width
 * lands differently on every device. Clamping at render time (never rewriting
 * the stored intent) keeps the tree proportional everywhere while still
 * restoring the user's own width on a roomier viewport.
 * @module dsh-reader/client/tree-width
 */

/** Smallest usable tree width (px). */
export const TREE_MIN = 180

/** Widest tree the user may pick by dragging (px). */
export const TREE_MAX = 520

/** Width used when nothing valid is stored (px). */
export const TREE_DEFAULT = 260

/** The tree never takes more than this share of the viewport width. */
const TREE_VIEWPORT_SHARE = 0.42

/**
 * Validate a persisted width (localStorage is user-writable): only finite
 * numbers inside the intent range survive; anything else falls back to the
 * default. The result is the intent — `clampTreeWidth` still narrows it to the
 * viewport at render time.
 */
export function readStoredTreeWidth(raw: string | null): number {
  if (raw === null || raw === '') return TREE_DEFAULT
  const value = Number(raw)
  if (!Number.isFinite(value)) return TREE_DEFAULT
  return Math.min(Math.max(value, TREE_MIN), TREE_MAX)
}

/**
 * The widest the tree may render at this viewport width (px). Falls back to the
 * absolute maximum when the viewport is unknown / non-positive.
 */
export function treeWidthCeiling(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return TREE_MAX
  return Math.max(TREE_MIN, Math.min(TREE_MAX, Math.round(viewportWidth * TREE_VIEWPORT_SHARE)))
}

/** The width actually rendered: the stored intent clamped into the viewport. */
export function clampTreeWidth(width: number, viewportWidth: number): number {
  const ceiling = treeWidthCeiling(viewportWidth)
  if (!Number.isFinite(width)) return Math.min(TREE_DEFAULT, ceiling)
  return Math.min(Math.max(Math.round(width), TREE_MIN), ceiling)
}
