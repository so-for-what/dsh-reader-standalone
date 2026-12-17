/**
 * Library layout constants (shared): the directory names the reader's
 * conventions are built on, in one place so the host services and the pure
 * modules can agree on them without importing each other.
 * @module dsh-reader/core/library-layout
 */

import { KNOWLEDGE_DIR } from './knowledge.ts'

/** Where the compare view files its assembled tables. */
export const COMPARE_DIR_NAME = '对比'

/** The per-workspace browsing root the reader is confined to. */
export const LIBRARY_DIR_NAME = 'library'

/** The formal archive: one folder per finished article, plus its value index. */
export const FORMAL_DIR_NAME = '正式'

/** The staging area: freshly downloaded PDFs waiting to be judged. */
export const STAGING_DIR_NAME = 'tmp'

/** The recycle bin (`library/.trash`): soft-deleted items, permanently removable. */
export const TRASH_DIR_NAME = '.trash'

/**
 * Directories the reader generates rather than the operator filing: they are
 * never articles, so the review index never lists them.
 */
export const GENERATED_DIR_NAMES: readonly string[] = [KNOWLEDGE_DIR, COMPARE_DIR_NAME]
