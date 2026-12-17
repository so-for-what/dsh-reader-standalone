/**
 * Library layout constants (shared): the directory names the reader's
 * conventions are built on, in one place so the host services and the pure
 * modules can agree on them without importing each other.
 * @module dsh-reader/core/library-layout
 */
/** Where the compare view files its assembled tables. */
export declare const COMPARE_DIR_NAME = "\u5BF9\u6BD4";
/** The per-workspace browsing root the reader is confined to. */
export declare const LIBRARY_DIR_NAME = "library";
/** The formal archive: one folder per finished article, plus its value index. */
export declare const FORMAL_DIR_NAME = "\u6B63\u5F0F";
/** The staging area: freshly downloaded PDFs waiting to be judged. */
export declare const STAGING_DIR_NAME = "tmp";
/** The recycle bin (`library/.trash`): soft-deleted items, permanently removable. */
export declare const TRASH_DIR_NAME = ".trash";
/**
 * Directories the reader generates rather than the operator filing: they are
 * never articles, so the review index never lists them.
 */
export declare const GENERATED_DIR_NAMES: readonly string[];
//# sourceMappingURL=library-layout.d.ts.map