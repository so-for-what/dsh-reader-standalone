/**
 * Framework-free state core of the reader: a small library store built on the
 * same subscribe/getSnapshot primitive as the sibling panels, so every
 * decision lives outside React (StrictMode-safe). Async work (directory and
 * annotation fetches) runs in the action layer.
 * @module dsh-reader/client/store
 */
import type { AnnotationKind, LibraryEntry, PdfAnnotationView, ReaderProgress, ReaderReadStatus, ReviewSyncReport } from '../core/types.ts';
import type { ReaderApi } from './api.ts';
/** A minimal external store usable with useSyncExternalStore. */
export interface StateHandle<S> {
    getSnapshot: () => S;
    subscribe: (listener: () => void) => () => void;
    update: (fn: (prev: S) => S) => void;
}
/** Create a state handle with an immutable snapshot (new object per update). */
export declare function createState<S>(initial: S): StateHandle<S>;
/** Library browser state. */
export interface LibraryState {
    /** Workspace cwd the library lives under. */
    root: string;
    /** rel path -> dir listing cache ('' = library root). */
    dirs: Record<string, LibraryEntry[]>;
    /** True when the library root directory does not exist. */
    missing: boolean;
    /** Expanded dir rel paths ('' is always expanded). */
    expanded: string[];
    /** Dirs currently fetching. */
    loading: string[];
    /** The open PDF rel path (null = none). */
    selected: string | null;
    /** Basename of the open PDF (for the stage header). */
    selectedName: string;
    /** In-place annotations of the open PDF. */
    annotations: PdfAnnotationView[];
    /** True while an annotations load/save is in flight. */
    annotationsLoading: boolean;
    /** Last annotations failure message (null = none). */
    annotationsError: string | null;
    /** The currently selected text (AI sidebar context), null = none. */
    selectionQuote: string | null;
    /** Page the current selection was made on. */
    selectionPage: number;
    /** Extracted text of the currently displayed page one page at a time. */
    pageText: string | null;
    /** Page number of the `pageText` snapshot. */
    pageTextNum: number;
    /** Total page count reported by the renderer (unknown until loaded). */
    totalPages: number;
    /** Bumped to force a PDF reload (annotations are rendered from the file). */
    docVersion: number;
    /** Pending jump request: go to this page (and optionally focus a mark). */
    jump: {
        id: string;
        page: number;
        nonce: number;
    } | null;
    /** Pending plain page request (outline / search navigation), not a mark. */
    gotoPage: {
        page: number;
        nonce: number;
    } | null;
    /** Pending search-hit focus: jump to a page and highlight one keyword hit on it. */
    searchFocus: {
        page: number;
        keyword: string;
        occurrence: number;
        nonce: number;
    } | null;
    /** Per-file reading progress (rel -> record), loaded once per workspace. */
    progresses: Record<string, ReaderProgress>;
    /** A pending “find similar papers” request (seed from the current article). */
    similarSeed: {
        title: string;
        mode: 'search' | 'precise';
        nonce: number;
    } | null;
    /** The multi-paper compare set (rel paths, capped at 4). */
    compareSet: string[];
    /** Whether the tree is in compare-pick mode (click files adds, not opens). */
    compareMode: boolean;
    /** A pending “open the compare panel” request (user clicked 开始对比). */
    compareRequest: {
        nonce: number;
    } | null;
}
/** Input for adding one in-place annotation. */
export interface NewAnnotationInput {
    page: number;
    kind: AnnotationKind;
    rect: [number, number, number, number];
    quadpoints?: number[];
    comment?: string;
    quote?: string;
    color?: string;
}
/** The library store with its async actions. */
export interface LibraryStore extends StateHandle<LibraryState> {
    setRoot: (root: string) => void;
    toggleDir: (rel: string) => void;
    openPdf: (rel: string) => void;
    addAnnotation: (input: NewAnnotationInput) => Promise<void>;
    /** Persist several annotations with one PDF reload (a cross-page selection writes one per page). */
    addAnnotations: (inputs: NewAnnotationInput[]) => Promise<void>;
    removeAnnotation: (id: string) => Promise<void>;
    /** Remove several annotations with one PDF reload. */
    removeAnnotations: (ids: string[]) => Promise<void>;
    updateAnnotation: (id: string, contents: string) => Promise<void>;
    setSelection: (quote: string, page: number) => void;
    clearSelection: () => void;
    setPageText: (page: number, text: string) => void;
    setTotalPages: (count: number) => void;
    refresh: () => void;
    jumpToAnnotation: (id: string, page: number) => void;
    clearJump: () => void;
    /** Request navigation to a plain page (outline / search); PdfStage consumes it. */
    goToPage: (page: number) => void;
    clearGotoPage: () => void;
    /** Focus a search hit: jump + highlight the nth keyword occurrence on its page. */
    focusSearch: (page: number, keyword: string, occurrence: number) => void;
    clearSearchFocus: () => void;
    /** Move a file/directory into another library dir (refreshes both listings). */
    /**
     * Reconcile one directory's review index.
     * @returns the report, or null when the call failed (error lands in
     *   `annotationsError` like every other tree operation).
     */
    syncReview: (dir: string) => Promise<ReviewSyncReport | null>;
    moveFile: (rel: string, dstDir: string) => Promise<boolean>;
    /** Promote a staging (tmp/) item into its own 正式/ article folder. */
    promoteFile: (rel: string) => Promise<boolean>;
    /** Copy a file/directory into another library dir (refreshes the target). */
    copyFile: (rel: string, dstDir: string) => Promise<boolean>;
    /** Move a file/directory into the library recycle bin (soft delete). */
    trashFile: (rel: string) => Promise<boolean>;
    /** Permanently delete a trashed item. */
    purgeFile: (rel: string) => Promise<boolean>;
    /** Write markdown text into a library .md file (save an edit). */
    saveMarkdown: (rel: string, content: string) => Promise<boolean>;
    /** Export the open PDF's annotations to `<pdf>.annotations.md`. */
    exportNotes: () => Promise<{
        ok: boolean;
        file?: string;
    }>;
    /** Force a re-list of the given dir path. */
    reloadDir: (rel: string) => Promise<void>;
    /** Mark one file's reading status (todo / reading / done). */
    markStatus: (rel: string, status: ReaderReadStatus) => Promise<void>;
    /** Flip one file's star. */
    toggleStar: (rel: string) => Promise<void>;
    /** Flip one file's to-read (backlog) flag. */
    toggleBacklog: (rel: string) => Promise<void>;
    /** Record the last-read page of one PDF (throttled by the caller). */
    savePage: (rel: string, page: number) => Promise<void>;
    /** Ask the reader to open “find similar” for the given article title. */
    requestSimilar: (title: string, mode?: 'search' | 'precise') => void;
    /** Actually open the recommend panel for a seeded title. */
    claimSimilarSeed: () => void;
    /** Wire the reader view open state for the compare panel. */
    compareOpen: () => void;
    /** Toggle one file into/out of the compare set (PDFs only, capped at 4). */
    toggleCompare: (rel: string) => void;
    /** Clear the compare set and leave compare-pick mode. */
    clearCompare: () => void;
    /** Flip the tree's compare-pick mode (click files adds, not opens). */
    setCompareMode: (on: boolean) => void;
    /** Ask the reader view to open the compare panel for the current set. */
    requestCompare: () => void;
    /** Consume a pending compare-open request (the panel mounted). */
    claimCompareRequest: () => void;
}
/** Create the library store wired to one api. */
export declare function createLibraryStore(api: ReaderApi): LibraryStore;
/** Open/close state of the reader floating view. */
export interface OpenState {
    open: boolean;
}
/** Controller toggling the reader view from the sidebar entry. */
export interface OpenController extends StateHandle<OpenState> {
    toggle: () => void;
    open: () => void;
    close: () => void;
}
/** Create the reader open controller (starts closed). */
export declare function createOpenController(): OpenController;
//# sourceMappingURL=store.d.ts.map