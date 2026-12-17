/**
 * React root mounting for the reader floating view. The view lives in its own
 * div appended to body; it renders nothing while closed (the open controller
 * gates it). DOM mounting failures are logged, never thrown.
 * @module dsh-reader/client/mount
 */
import type { LibraryStore, OpenController } from './store.ts';
/**
 * Mount the reader view into its own body-level container.
 * @returns disposer unmounting the React root and removing the container.
 */
export declare function mountReader(store: LibraryStore, controller: OpenController): () => void;
//# sourceMappingURL=mount.d.ts.map