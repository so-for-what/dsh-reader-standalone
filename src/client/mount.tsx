/**
 * React root mounting for the reader floating view. The view lives in its own
 * div appended to body; it renders nothing while closed (the open controller
 * gates it). DOM mounting failures are logged, never thrown.
 * @module dsh-reader/client/mount
 */

import { createRoot, type Root } from 'react-dom/client'
import { useSyncExternalStore } from 'react'
import type { LibraryStore, OpenController } from './store.ts'
import { ReaderView } from './components/ReaderView.tsx'
import { startThemeSync } from './theme.ts'

/** Top-level component gating the view on the open controller. */
function ReaderApp({ store, controller }: { store: LibraryStore; controller: OpenController }): JSX.Element | null {
  const open = useSyncExternalStore(controller.subscribe, () => controller.getSnapshot().open)
  if (!open) return null
  return <ReaderView store={store} controller={controller} />
}

/**
 * Mount the reader view into its own body-level container.
 * @returns disposer unmounting the React root and removing the container.
 */
export function mountReader(store: LibraryStore, controller: OpenController): () => void {
  // Applies the reader's colour preference before the first paint and keeps it in
  // step with the OS while the preference is `auto`. Mount-time rather than
  // per-view: the floating view opens and closes, but the theme outlives it.
  const stopTheme = startThemeSync()
  const container = document.createElement('div')
  container.dataset.dshReaderView = ''
  document.body.appendChild(container)
  let root: Root
  try {
    root = createRoot(container)
    root.render(<ReaderApp store={store} controller={controller} />)
  } catch (error) {
    console.error('[dsh-reader] mount failed:', error)
    container.remove()
    stopTheme()
    return () => {}
  }
  return () => {
    try {
      root.unmount()
    } catch {
      // already unmounted
    }
    container.remove()
    stopTheme()
  }
}