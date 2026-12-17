/**
 * useDialogSizing: size AND position control for the reader's popup dialogs
 * (the AI sidebar, stats, compare, recommend, …). Lets the user
 *  - drag the dialog HEADER to move it anywhere on screen,
 *  - drag the bottom-right RESIZE handle to resize it,
 *  - toggle fullscreen from the header.
 * The last custom size AND last position are remembered in localStorage (keyed
 * per dialog), so the next popup reopens where and how big the user left it.
 * `dialogStyle` is undefined while no custom size/position exists (the CSS
 * default centering applies) or while fullscreen wins; a dialog harness only
 * renders the resize handle when not fullscreen.
 *
 * The pure helpers (storage parse / clamping) are exported for tests.
 *
 * The remembered size and position are stored UNCLAMPED and re-clamped against
 * the live viewport on every render (`effectiveDialogSize` + the resize
 * listener), because CSS pixels are not portable across devices: a size the
 * user dragged out on a 100%-scaled window is oversized on the same machine at
 * 125% display scaling (and vice versa). Clamping at render time — rather than
 * overwriting the stored value — means shrinking the window and growing it back
 * restores the size the user actually chose.
 * @module dsh-reader/client/use-dialog-size
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** A user-chosen dialog size in CSS pixels. */
export interface DialogSize {
  width: number
  height: number
}

/** A user-chosen dialog top-left corner in viewport coordinates. */
export interface DialogPosition {
  x: number
  y: number
}

/** A viewport footprint in CSS pixels. */
export interface Viewport {
  width: number
  height: number
}

/** Smallest usable dialog footprint (px). */
const MIN_WIDTH = 360
const MIN_HEIGHT = 360

/** Edge margin kept between a dialog and the viewport (px). */
const VIEWPORT_MARGIN = 16

/** When dragging, how much of the dialog must stay visible in the viewport. */
const MOVE_MARGIN = 8

/** Parse + validate a stored size; malformed or missing → null. */
export function readStoredSize(raw: string | null): DialogSize | null {
  if (raw === null || raw === '') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as Record<string, unknown>
    if (typeof record.width !== 'number' || typeof record.height !== 'number') return null
    if (!Number.isFinite(record.width) || !Number.isFinite(record.height)) return null
    return { width: Math.max(record.width, MIN_WIDTH), height: Math.max(record.height, MIN_HEIGHT) }
  } catch {
    return null
  }
}

/** Parse + validate a stored position; malformed or missing → null. */
export function readStoredPosition(raw: string | null): DialogPosition | null {
  if (raw === null || raw === '') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as Record<string, unknown>
    if (typeof record.x !== 'number' || typeof record.y !== 'number') return null
    if (!Number.isFinite(record.x) || !Number.isFinite(record.y)) return null
    return { x: record.x, y: record.y }
  } catch {
    return null
  }
}

/** Load a stored size for a key (null in non-browser environments). */
export function loadStoredSize(key: string): DialogSize | null {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return null
  return readStoredSize(window.localStorage.getItem(key))
}

/** Load a stored position for a key (null in non-browser environments). */
export function loadStoredPosition(key: string): DialogPosition | null {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return null
  return readStoredPosition(window.localStorage.getItem(key))
}

/** Persist a custom size (best-effort; quota / privacy-mode failures are ignored). */
export function storeSize(key: string, size: DialogSize): void {
  try {
    window.localStorage?.setItem(key, JSON.stringify(size))
  } catch {
    // Resizing still works for this session even if persistence fails.
  }
}

/** Persist a custom position (best-effort). */
export function storePosition(key: string, position: DialogPosition): void {
  try {
    window.localStorage?.setItem(key, JSON.stringify(position))
  } catch {
    // Moving still works for this session even if persistence fails.
  }
}

/** Clamp a size to usable bounds and the current viewport. */
export function clampSize(
  width: number,
  height: number,
  viewport?: Viewport,
): DialogSize {
  const vw = viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 1200)
  const vh = viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 800)
  return {
    width: Math.min(Math.max(Math.round(width), MIN_WIDTH), vw - VIEWPORT_MARGIN),
    height: Math.min(Math.max(Math.round(height), MIN_HEIGHT), vh - VIEWPORT_MARGIN),
  }
}

/**
 * The size a dialog should actually render at: the remembered size clamped into
 * the live viewport (null while no custom size exists → CSS default applies).
 * The stored value is never rewritten, so a viewport that grows back restores
 * the user's own size instead of leaving it stuck at the shrunken one.
 */
export function effectiveDialogSize(size: DialogSize | null, viewport: Viewport): DialogSize | null {
  if (size === null) return null
  return clampSize(size.width, size.height, viewport)
}

/** Clamp a top-left position so at least `MOVE_MARGIN`px stays in view. */
export function clampPosition(
  x: number,
  y: number,
  size: { width: number; height: number },
  viewport?: Viewport,
): DialogPosition {
  const vw = viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 1200)
  const vh = viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 800)
  const minX = MOVE_MARGIN - size.width + MOVE_MARGIN
  const maxX = vw - MOVE_MARGIN
  const minY = MOVE_MARGIN - size.height + MOVE_MARGIN
  const maxY = vh - MOVE_MARGIN
  return { x: Math.min(Math.max(Math.round(x), minX), maxX), y: Math.min(Math.max(Math.round(y), minY), maxY) }
}

/** Current viewport size (browser-guarded). */
function currentViewport(): Viewport {
  return {
    width: typeof window !== 'undefined' ? window.innerWidth : 1200,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }
}

/** The derivative position-store key of one dialog's storage key. */
function positionKeyOf(storageKey: string): string {
  return `${storageKey}\u0000pos`
}

/**
 * Wire one popup dialog to header-drag (move), drag-resize and fullscreen.
 * Attach `dialogRef` to the dialog element, spread `resizeHandleProps` onto a
 * bottom-right handle, spread `headerDragProps` onto the header, and apply
 * `dialogStyle` (undefined → CSS default centering). `toggleFullscreen` flips
 * a fullscreen flag the dialog should reflect via a CSS class.
 */
export function useDialogSizing(storageKey: string) {
  const [fullscreen, setFullscreen] = useState(false)
  const [size, setSize] = useState<DialogSize | null>(() => loadStoredSize(storageKey))
  const [position, setPosition] = useState<DialogPosition | null>(() => loadStoredPosition(positionKeyOf(storageKey)))
  const [viewport, setViewport] = useState<Viewport>(currentViewport)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null)
  const moveRef = useRef<{ pointerX: number; pointerY: number; left: number; top: number } | null>(null)

  /** Flip fullscreen; the stored custom size/position are kept and restored on exit. */
  const toggleFullscreen = useCallback((): void => {
    setFullscreen((value) => !value)
  }, [])

  /**
   * Track the live viewport. Fires on window resize, on browser zoom and on a
   * display-scaling change (the latter two both land as a viewport resize), so
   * a remembered size/position is re-clamped for whatever screen the dialog is
   * reopened or re-laid-out on.
   */
  useEffect(() => {
    const sync = (): void => {
      const next = currentViewport()
      setViewport((previous) => (previous.width === next.width && previous.height === next.height ? previous : next))
    }
    window.addEventListener('resize', sync)
    window.visualViewport?.addEventListener('resize', sync)
    return () => {
      window.removeEventListener('resize', sync)
      window.visualViewport?.removeEventListener('resize', sync)
    }
  }, [])

  /**
   * Re-clamp the remembered position whenever the viewport changes (a position
   * stored on a larger window must not park the dialog off-screen after a
   * resize / reopen / display-scaling change).
   */
  useLayoutEffect(() => {
    if (position === null) return
    const dialog = dialogRef.current
    if (dialog === null) return
    const rect = dialog.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return
    const clamped = clampPosition(position.x, position.y, { width: rect.width, height: rect.height }, viewport)
    if (clamped.x !== position.x || clamped.y !== position.y) setPosition(clamped)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewport])

  /** Start moving the dialog by grabbing the header (non-interactive area). */
  const onHeaderPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (fullscreen) return
    if ((event.target as HTMLElement).closest('button, select, input, a, textarea, [data-no-drag]')) return
    const dialog = dialogRef.current
    if (dialog === null) return
    event.preventDefault()
    const rect = dialog.getBoundingClientRect()
    moveRef.current = { pointerX: event.clientX, pointerY: event.clientY, left: rect.left, top: rect.top }
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // No active pointer (synthetic / automated events): dragging still works
      // because the move handlers are on the same element.
    }
  }, [fullscreen])

  /** Track the header drag into a clamped position. */
  const onHeaderPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const move = moveRef.current
    if (move === null) return
    event.preventDefault()
    const dialog = dialogRef.current
    const rect = dialog?.getBoundingClientRect()
    const size = rect !== null && rect !== undefined ? { width: rect.width, height: rect.height } : { width: 680, height: 480 }
    const next = clampPosition(move.left + (event.clientX - move.pointerX), move.top + (event.clientY - move.pointerY), size)
    setPosition(next)
  }, [])

  /** End the header drag and persist whatever position the dialog landed on. */
  const onHeaderPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (moveRef.current === null) return
    moveRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const dialog = dialogRef.current
    if (dialog !== null) {
      const rect = dialog.getBoundingClientRect()
      storePosition(positionKeyOf(storageKey), clampPosition(rect.left, rect.top, { width: rect.width, height: rect.height }))
    }
  }, [storageKey])

  /** Start dragging from the handle: capture the dialog's current size. */
  const onResizePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    const rect = dialogRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    dragRef.current = { x: event.clientX, y: event.clientY, width: rect.width, height: rect.height }
    event.currentTarget.setPointerCapture(event.pointerId)
  }, [])

  /** Track the drag into a clamped custom size. */
  const onResizePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (drag === null) return
    event.preventDefault()
    const next = clampSize(drag.width + (event.clientX - drag.x), drag.height + (event.clientY - drag.y))
    setSize(next)
  }, [])

  /** End the drag and persist whatever size the dialog landed on. */
  const onResizePointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (dragRef.current === null) return
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const rect = dialogRef.current?.getBoundingClientRect()
    if (rect !== undefined && rect.width > 10 && rect.height > 10) {
      storeSize(storageKey, { width: Math.round(rect.width), height: Math.round(rect.height) })
    }
  }, [storageKey])

  return {
    fullscreen,
    toggleFullscreen,
    dialogRef,
    /**
     * Undefined → the CSS default centering applies; fullscreen ignores the
     * custom size/position. A user position also pins the dialog (rather than
     * centering) via fixed left/top. The remembered size is rendered CLAMPED to
     * the live viewport (never rewritten), so the same stored preference fits a
     * 100%- and a 125%-scaled display alike and comes back in full on a roomier
     * viewport.
     */
    dialogStyle: (() => {
      if (fullscreen) return undefined
      const style: Record<string, string> = {}
      const rendered = effectiveDialogSize(size, viewport)
      if (rendered !== null) {
        style.width = `${rendered.width}px`
        style.height = `${rendered.height}px`
      }
      if (position !== null) {
        style.left = `${position.x}px`
        style.top = `${position.y}px`
        style.transform = 'none'
        style.margin = '0'
      }
      return Object.keys(style).length > 0 ? style : undefined
    })(),
    /** Props to spread onto the dialog HEADER to enable dragging it around. */
    headerDragProps: {
      onPointerDown: onHeaderPointerDown,
      onPointerMove: onHeaderPointerMove,
      onPointerUp: onHeaderPointerUp,
      onPointerCancel: onHeaderPointerUp,
    },
    resizeHandleProps: {
      onPointerDown: onResizePointerDown,
      onPointerMove: onResizePointerMove,
      onPointerUp: onResizePointerUp,
      onPointerCancel: onResizePointerUp,
    },
  }
}
