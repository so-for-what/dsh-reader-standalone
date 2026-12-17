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
/** A user-chosen dialog size in CSS pixels. */
export interface DialogSize {
    width: number;
    height: number;
}
/** A user-chosen dialog top-left corner in viewport coordinates. */
export interface DialogPosition {
    x: number;
    y: number;
}
/** A viewport footprint in CSS pixels. */
export interface Viewport {
    width: number;
    height: number;
}
/** Parse + validate a stored size; malformed or missing → null. */
export declare function readStoredSize(raw: string | null): DialogSize | null;
/** Parse + validate a stored position; malformed or missing → null. */
export declare function readStoredPosition(raw: string | null): DialogPosition | null;
/** Load a stored size for a key (null in non-browser environments). */
export declare function loadStoredSize(key: string): DialogSize | null;
/** Load a stored position for a key (null in non-browser environments). */
export declare function loadStoredPosition(key: string): DialogPosition | null;
/** Persist a custom size (best-effort; quota / privacy-mode failures are ignored). */
export declare function storeSize(key: string, size: DialogSize): void;
/** Persist a custom position (best-effort). */
export declare function storePosition(key: string, position: DialogPosition): void;
/** Clamp a size to usable bounds and the current viewport. */
export declare function clampSize(width: number, height: number, viewport?: Viewport): DialogSize;
/**
 * The size a dialog should actually render at: the remembered size clamped into
 * the live viewport (null while no custom size exists → CSS default applies).
 * The stored value is never rewritten, so a viewport that grows back restores
 * the user's own size instead of leaving it stuck at the shrunken one.
 */
export declare function effectiveDialogSize(size: DialogSize | null, viewport: Viewport): DialogSize | null;
/** Clamp a top-left position so at least `MOVE_MARGIN`px stays in view. */
export declare function clampPosition(x: number, y: number, size: {
    width: number;
    height: number;
}, viewport?: Viewport): DialogPosition;
/**
 * Wire one popup dialog to header-drag (move), drag-resize and fullscreen.
 * Attach `dialogRef` to the dialog element, spread `resizeHandleProps` onto a
 * bottom-right handle, spread `headerDragProps` onto the header, and apply
 * `dialogStyle` (undefined → CSS default centering). `toggleFullscreen` flips
 * a fullscreen flag the dialog should reflect via a CSS class.
 */
export declare function useDialogSizing(storageKey: string): {
    fullscreen: boolean;
    toggleFullscreen: () => void;
    dialogRef: import("react").MutableRefObject<HTMLDivElement | null>;
    /**
     * Undefined → the CSS default centering applies; fullscreen ignores the
     * custom size/position. A user position also pins the dialog (rather than
     * centering) via fixed left/top. The remembered size is rendered CLAMPED to
     * the live viewport (never rewritten), so the same stored preference fits a
     * 100%- and a 125%-scaled display alike and comes back in full on a roomier
     * viewport.
     */
    dialogStyle: Record<string, string> | undefined;
    /** Props to spread onto the dialog HEADER to enable dragging it around. */
    headerDragProps: {
        onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
        onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
        onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void;
        onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void;
    };
    resizeHandleProps: {
        onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
        onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
        onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void;
        onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void;
    };
};
//# sourceMappingURL=use-dialog-size.d.ts.map