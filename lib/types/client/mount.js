import { jsx as _jsx } from "react/jsx-runtime";
/**
 * React root mounting for the reader floating view. The view lives in its own
 * div appended to body; it renders nothing while closed (the open controller
 * gates it). DOM mounting failures are logged, never thrown.
 * @module dsh-reader/client/mount
 */
import { createRoot } from 'react-dom/client';
import { useSyncExternalStore } from 'react';
import { ReaderView } from "./components/ReaderView.js";
import { startThemeSync } from "./theme.js";
/** Top-level component gating the view on the open controller. */
function ReaderApp({ store, controller }) {
    const open = useSyncExternalStore(controller.subscribe, () => controller.getSnapshot().open);
    if (!open)
        return null;
    return _jsx(ReaderView, { store: store, controller: controller });
}
/**
 * Mount the reader view into its own body-level container.
 * @returns disposer unmounting the React root and removing the container.
 */
export function mountReader(store, controller) {
    // Applies the reader's colour preference before the first paint and keeps it in
    // step with the OS while the preference is `auto`. Mount-time rather than
    // per-view: the floating view opens and closes, but the theme outlives it.
    const stopTheme = startThemeSync();
    const container = document.createElement('div');
    container.dataset.dshReaderView = '';
    document.body.appendChild(container);
    let root;
    try {
        root = createRoot(container);
        root.render(_jsx(ReaderApp, { store: store, controller: controller }));
    }
    catch (error) {
        console.error('[dsh-reader] mount failed:', error);
        container.remove();
        stopTheme();
        return () => { };
    }
    return () => {
        try {
            root.unmount();
        }
        catch {
            // already unmounted
        }
        container.remove();
        stopTheme();
    };
}
