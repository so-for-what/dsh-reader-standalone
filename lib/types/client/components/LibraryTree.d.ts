/**
 * Library tree: recursive directory browser over the library store's cached
 * listings. Only directories and readable files (pdf + md) appear. Each row
 * carries a hover menu for in-library file management — move, copy, delete
 * (to the recycle bin) and permanent expunge (trash items only). Move/copy
 * pick a destination from a directory-tree picker fed by the store.
 * @module dsh-reader/client/components/LibraryTree
 */
import type { LibraryStore } from '../store.ts';
/** The library tree plus its loading/empty states. */
export declare function LibraryTree({ store }: {
    store: LibraryStore;
}): JSX.Element;
//# sourceMappingURL=LibraryTree.d.ts.map