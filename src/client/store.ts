/**
 * Framework-free state core of the reader: a small library store built on the
 * same subscribe/getSnapshot primitive as the sibling panels, so every
 * decision lives outside React (StrictMode-safe). Async work (directory and
 * annotation fetches) runs in the action layer.
 * @module dsh-reader/client/store
 */

import type { AnnotationKind, LibraryEntry, PdfAnnotationView, ReaderProgress, ReaderReadStatus, ReviewSyncReport } from '../core/types.ts'
import type { ReaderApi } from './api.ts'

/** Directory part of a rel path ('' when the path is at the library root). */
function srcDirOf(rel: string): string {
  const index = rel.lastIndexOf('/')
  return index > 0 ? rel.slice(0, index) : ''
}

/** Basename of a rel path. */
function basenameOf(rel: string): string {
  const index = rel.lastIndexOf('/')
  return index >= 0 ? rel.slice(index + 1) : rel
}

// ─── state primitive ────────────────────────────────────────────────────────

/** A minimal external store usable with useSyncExternalStore. */
export interface StateHandle<S> {
  getSnapshot: () => S
  subscribe: (listener: () => void) => () => void
  update: (fn: (prev: S) => S) => void
}

/** Create a state handle with an immutable snapshot (new object per update). */
export function createState<S>(initial: S): StateHandle<S> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update(fn) {
      const next = fn(state)
      if (next === state) return
      state = next
      for (const listener of listeners) listener()
    },
  }
}

// ─── library store ──────────────────────────────────────────────────────────

/** Library browser state. */
export interface LibraryState {
  /** Workspace cwd the library lives under. */
  root: string
  /** rel path -> dir listing cache ('' = library root). */
  dirs: Record<string, LibraryEntry[]>
  /** True when the library root directory does not exist. */
  missing: boolean
  /** Expanded dir rel paths ('' is always expanded). */
  expanded: string[]
  /** Dirs currently fetching. */
  loading: string[]
  /** The open PDF rel path (null = none). */
  selected: string | null
  /** Basename of the open PDF (for the stage header). */
  selectedName: string
  /** In-place annotations of the open PDF. */
  annotations: PdfAnnotationView[]
  /** True while an annotations load/save is in flight. */
  annotationsLoading: boolean
  /** Last annotations failure message (null = none). */
  annotationsError: string | null
  /** The currently selected text (AI sidebar context), null = none. */
  selectionQuote: string | null
  /** Page the current selection was made on. */
  selectionPage: number
  /** Extracted text of the currently displayed page one page at a time. */
  pageText: string | null
  /** Page number of the `pageText` snapshot. */
  pageTextNum: number
  /** Total page count reported by the renderer (unknown until loaded). */
  totalPages: number
  /** Bumped to force a PDF reload (annotations are rendered from the file). */
  docVersion: number
  /** Pending jump request: go to this page (and optionally focus a mark). */
  jump: { id: string; page: number; nonce: number } | null
  /** Pending plain page request (outline / search navigation), not a mark. */
  gotoPage: { page: number; nonce: number } | null
  /** Pending search-hit focus: jump to a page and highlight one keyword hit on it. */
  searchFocus: { page: number; keyword: string; occurrence: number; nonce: number } | null
  /** Per-file reading progress (rel -> record), loaded once per workspace. */
  progresses: Record<string, ReaderProgress>
  /** A pending “find similar papers” request (seed from the current article). */
  similarSeed: { title: string; mode: 'search' | 'precise'; nonce: number } | null
  /** The multi-paper compare set (rel paths, capped at 4). */
  compareSet: string[]
  /** Whether the tree is in compare-pick mode (click files adds, not opens). */
  compareMode: boolean
  /** A pending “open the compare panel” request (user clicked 开始对比). */
  compareRequest: { nonce: number } | null
}

/** Input for adding one in-place annotation. */
export interface NewAnnotationInput {
  page: number
  kind: AnnotationKind
  rect: [number, number, number, number]
  quadpoints?: number[]
  comment?: string
  quote?: string
  color?: string
}

/** Whether two annotation rects are close enough to be the same mark. */
function sameRect(a: number[], b: number[]): boolean {
  return Math.abs(a[0] - b[0]) < 2 && Math.abs(a[1] - b[1]) < 2 && Math.abs(a[2] - b[2]) < 2 && Math.abs(a[3] - b[3]) < 2
}

/** Merge a patch into one progress record (missing fields keep their defaults). */
function mergeProgress(prev: ReaderProgress | undefined, rel: string, patch: { status?: ReaderReadStatus; starred?: boolean; page?: number; backlog?: boolean }): ReaderProgress {
  return {
    rel,
    status: patch.status ?? prev?.status ?? 'todo',
    starred: patch.starred ?? prev?.starred ?? false,
    page: patch.page ?? prev?.page ?? 0,
    backlog: patch.backlog ?? prev?.backlog ?? false,
    updatedAt: Date.now(),
  }
}

/** The library store with its async actions. */
export interface LibraryStore extends StateHandle<LibraryState> {
  setRoot: (root: string) => void
  toggleDir: (rel: string) => void
  openPdf: (rel: string) => void
  addAnnotation: (input: NewAnnotationInput) => Promise<void>
  /** Persist several annotations with one PDF reload (a cross-page selection writes one per page). */
  addAnnotations: (inputs: NewAnnotationInput[]) => Promise<void>
  removeAnnotation: (id: string) => Promise<void>
  /** Remove several annotations with one PDF reload. */
  removeAnnotations: (ids: string[]) => Promise<void>
  updateAnnotation: (id: string, contents: string) => Promise<void>
  setSelection: (quote: string, page: number) => void
  clearSelection: () => void
  setPageText: (page: number, text: string) => void
  setTotalPages: (count: number) => void
  refresh: () => void
  jumpToAnnotation: (id: string, page: number) => void
  clearJump: () => void
  /** Request navigation to a plain page (outline / search); PdfStage consumes it. */
  goToPage: (page: number) => void
  clearGotoPage: () => void
  /** Focus a search hit: jump + highlight the nth keyword occurrence on its page. */
  focusSearch: (page: number, keyword: string, occurrence: number) => void
  clearSearchFocus: () => void
  /** Move a file/directory into another library dir (refreshes both listings). */
  /**
   * Reconcile one directory's review index.
   * @returns the report, or null when the call failed (error lands in
   *   `annotationsError` like every other tree operation).
   */
  syncReview: (dir: string) => Promise<ReviewSyncReport | null>
  moveFile: (rel: string, dstDir: string) => Promise<boolean>
  /** Promote a staging (tmp/) item into its own 正式/ article folder. */
  promoteFile: (rel: string) => Promise<boolean>
  /** Copy a file/directory into another library dir (refreshes the target). */
  copyFile: (rel: string, dstDir: string) => Promise<boolean>
  /** Move a file/directory into the library recycle bin (soft delete). */
  trashFile: (rel: string) => Promise<boolean>
  /** Permanently delete a trashed item. */
  purgeFile: (rel: string) => Promise<boolean>
  /** Write markdown text into a library .md file (save an edit). */
  saveMarkdown: (rel: string, content: string) => Promise<boolean>
  /** Export the open PDF's annotations to `<pdf>.annotations.md`. */
  exportNotes: () => Promise<{ ok: boolean; file?: string }>
  /** Force a re-list of the given dir path. */
  reloadDir: (rel: string) => Promise<void>
  /** Mark one file's reading status (todo / reading / done). */
  markStatus: (rel: string, status: ReaderReadStatus) => Promise<void>
  /** Flip one file's star. */
  toggleStar: (rel: string) => Promise<void>
  /** Flip one file's to-read (backlog) flag. */
  toggleBacklog: (rel: string) => Promise<void>
  /** Record the last-read page of one PDF (throttled by the caller). */
  savePage: (rel: string, page: number) => Promise<void>
  /** Ask the reader to open “find similar” for the given article title. */
  requestSimilar: (title: string, mode?: 'search' | 'precise') => void
  /** Actually open the recommend panel for a seeded title. */
  claimSimilarSeed: () => void
  /** Wire the reader view open state for the compare panel. */
  compareOpen: () => void
  /** Toggle one file into/out of the compare set (PDFs only, capped at 4). */
  toggleCompare: (rel: string) => void
  /** Clear the compare set and leave compare-pick mode. */
  clearCompare: () => void
  /** Flip the tree's compare-pick mode (click files adds, not opens). */
  setCompareMode: (on: boolean) => void
  /** Ask the reader view to open the compare panel for the current set. */
  requestCompare: () => void
  /** Consume a pending compare-open request (the panel mounted). */
  claimCompareRequest: () => void
}

/** Create the library store wired to one api. */
export function createLibraryStore(api: ReaderApi): LibraryStore {
  const handle = createState<LibraryState>({
    root: '',
    dirs: {},
    missing: false,
    expanded: [],
    loading: [],
    selected: null,
    selectedName: '',
    annotations: [],
    annotationsLoading: false,
    annotationsError: null,
    selectionQuote: null,
    selectionPage: 1,
    pageText: null,
    pageTextNum: 1,
    totalPages: 0,
    docVersion: 0,
    jump: null,
    gotoPage: null,
    searchFocus: null,
    progresses: {},
    similarSeed: null,
    compareSet: [],
    compareMode: false,
    compareRequest: null,
  })

  /** Load one dir's listing into the cache. */
  const ensureDir = async (root: string, rel: string): Promise<void> => {
    const state = handle.getSnapshot()
    if (state.root !== root || state.dirs[rel] !== undefined || state.loading.includes(rel)) return
    handle.update((prev) => ({ ...prev, loading: [...prev.loading, rel] }))
    const result = await api.list(root, rel)
    handle.update((prev) => {
      if (prev.root !== root) return prev
      if (rel !== '' && !prev.expanded.includes(rel)) {
        return { ...prev, loading: prev.loading.filter((item) => item !== rel) }
      }
      const dirs = { ...prev.dirs }
      if (result.ok) {
        dirs[rel] = result.value.entries
        return { ...prev, dirs, missing: rel === '' ? result.value.missing : prev.missing, loading: prev.loading.filter((item) => item !== rel) }
      }
      delete dirs[rel]
      return { ...prev, dirs, loading: prev.loading.filter((item) => item !== rel) }
    })
  }

  /** Drop cached subtrees under a collapsed dir (its own key included). */
  const dropSubtree = (dirs: Record<string, LibraryEntry[]>, rel: string): Record<string, LibraryEntry[]> => {
    const prefix = rel === '' ? '' : `${rel}/`
    const next: Record<string, LibraryEntry[]> = {}
    for (const key of Object.keys(dirs)) {
      if (rel !== '' && (key === rel || key.startsWith(prefix))) continue
      next[key] = dirs[key]
    }
    return next
  }

  /** Load annotations for the open PDF (guarded against switches). */
  const loadAnnotationsFor = async (root: string, rel: string): Promise<void> => {
    handle.update((prev) => (prev.root === root && prev.selected === rel ? { ...prev, annotationsLoading: true } : prev))
    const result = await api.listAnnotations(root, rel)
    handle.update((prev) => {
      if (prev.root !== root || prev.selected !== rel) return prev
      if (!result.ok) return { ...prev, annotations: [], annotationsLoading: false, annotationsError: result.error.message }
      return { ...prev, annotations: result.value, annotationsLoading: false, annotationsError: null }
    })
  }

  /** Load the per-workspace reading-progress records (guarded against root switches). */
  const loadProgressInto = async (root: string): Promise<void> => {
    const result = await api.listProgress(root)
    handle.update((prev) => {
      if (prev.root !== root) return prev
      if (!result.ok) return prev
      return { ...prev, progresses: result.value }
    })
  }

  /** Force a PDF reload so in-place annotations re-render from the file. */
  const bumpDocVersion = (): void => {
    handle.update((prev) => ({ ...prev, docVersion: prev.docVersion + 1 }))
  }

  /** Lowercased extension of a library rel path ('' when none). */
  const extOfRel = (rel: string): string => {
    const base = rel.split('/').pop() ?? rel
    const dot = base.lastIndexOf('.')
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
  }

  /** Generate a unique annotation id. */
  const makeAnnotationId = (): string => `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

  /** Persist several annotations with one PDF reload (idempotent per spot). */
  const writeAnnotations = async (inputs: NewAnnotationInput[]): Promise<void> => {
    const current = handle.getSnapshot()
    if (current.root === '' || current.selected === null || inputs.length === 0) return
    const sent: Array<{ view: PdfAnnotationView; ok: boolean; error?: string }> = []
    for (const input of inputs) {
      const view: PdfAnnotationView = {
        id: makeAnnotationId(),
        page: input.page,
        kind: input.kind,
        rect: input.rect,
        quadpoints: input.quadpoints,
        comment: input.comment,
        quote: input.quote,
        color: input.color,
      }
      const result = await api.addAnnotation(current.root, current.selected, { ...input, id: view.id })
      sent.push(result.ok ? { view, ok: true } : { view, ok: false, error: result.error.message })
    }
    const added = sent.filter((item) => item.ok).map((item) => item.view)
    // De-dup within the batch itself first (two identical marks in one write),
    // then against the already-persisted annotations.
    const selfDeduped = added.filter((view, index, all) => all.findIndex((other) => other.page === view.page && other.kind === view.kind && sameRect(other.rect, view.rect)) === index)
    const firstError = sent.find((item) => !item.ok)?.error ?? null
    handle.update((prev) => {
      if (prev.root !== current.root || prev.selected !== current.selected) return prev
      const unique = selfDeduped.filter((view) => !prev.annotations.some((item) => item.page === view.page && item.kind === view.kind && sameRect(item.rect, view.rect)))
      return { ...prev, annotations: [...prev.annotations, ...unique], annotationsError: firstError }
    })
    if (added.length > 0) {
      bumpDocVersion()
      void loadAnnotationsFor(current.root, current.selected)
    }
  }

  /** Remove several annotations with one PDF reload. */
  const eraseAnnotations = async (ids: string[]): Promise<void> => {
    const current = handle.getSnapshot()
    if (current.root === '' || current.selected === null) return
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return
    const removed: string[] = []
    let firstError: string | null = null
    for (const id of uniqueIds) {
      const result = await api.removeAnnotation(current.root, current.selected, id)
      if (result.ok) removed.push(id)
      else if (firstError === null) firstError = result.error.message
    }
    handle.update((prev) => {
      if (prev.root !== current.root || prev.selected !== current.selected) return prev
      return { ...prev, annotations: prev.annotations.filter((item) => !removed.includes(item.id)), annotationsError: firstError }
    })
    if (removed.length > 0) {
      bumpDocVersion()
      void loadAnnotationsFor(current.root, current.selected)
    }
  }

  const store: LibraryStore = Object.assign(handle, {
    setRoot(root: string) {
      handle.update((prev) => (prev.root === root ? prev : {
        ...prev,
        root,
        dirs: {},
        missing: false,
        expanded: [],
        loading: [],
        selected: null,
        selectedName: '',
        annotations: [],
        annotationsLoading: false,
        annotationsError: null,
        selectionQuote: null,
        selectionPage: 1,
        pageText: null,
        pageTextNum: 1,
        totalPages: 0,
        progresses: {},
        similarSeed: null,
        compareSet: [],
        compareMode: false,
        compareRequest: null,
      }))
      if (root !== '') {
        void ensureDir(root, '')
        void loadProgressInto(root)
      }
    },
    toggleDir(rel: string) {
      const state = handle.getSnapshot()
      const expanded = state.expanded.includes(rel)
      if (expanded) {
        handle.update((prev) => ({
          ...prev,
          expanded: prev.expanded.filter((item) => item !== rel),
          dirs: dropSubtree(prev.dirs, rel),
        }))
      } else {
        handle.update((prev) => ({ ...prev, expanded: [...prev.expanded, rel] }))
        void ensureDir(state.root, rel)
      }
    },
    openPdf(rel: string) {
      const name = rel.split('/').pop() ?? rel
      const state = handle.getSnapshot()
      if (state.selected !== rel) {
        const isPdf = extOfRel(rel) === 'pdf'
        handle.update((prev) => ({ ...prev, selected: rel, selectedName: name, annotations: [], annotationsLoading: isPdf, annotationsError: null }))
        if (state.root !== '' && isPdf) void loadAnnotationsFor(state.root, rel)
        // Auto-mark "reading" the first time a file is opened; a deliberately
        // finished file stays "done" until the user opens it again knowingly.
        if (state.root !== '') {
          const prev = state.progresses[rel]
          if (prev === undefined || prev.status === 'todo') void this.markStatus(rel, 'reading')
        }
      }
    },
    async addAnnotation(input: NewAnnotationInput) {
      await writeAnnotations([input])
    },
    async addAnnotations(inputs: NewAnnotationInput[]) {
      await writeAnnotations(inputs)
    },
    async removeAnnotation(id: string) {
      await eraseAnnotations([id])
    },
    async removeAnnotations(ids: string[]) {
      await eraseAnnotations(ids)
    },
    async updateAnnotation(id: string, contents: string) {
      const current = handle.getSnapshot()
      if (current.root === '' || current.selected === null) return
      const result = await api.updateAnnotation(current.root, current.selected, id, contents)
      if (!result.ok) {
        handle.update((prev) => (prev.root === current.root && prev.selected === current.selected ? { ...prev, annotationsError: result.error.message } : prev))
        return
      }
      handle.update((prev) => {
        if (prev.root !== current.root || prev.selected !== current.selected) return prev
        return {
          ...prev,
          annotations: prev.annotations.map((item) => (item.id === id ? { ...item, comment: contents } : item)),
          annotationsError: null,
        }
      })
      bumpDocVersion()
      void loadAnnotationsFor(current.root, current.selected)
    },
    setSelection(quote: string, page: number) {
      handle.update((prev) => (prev.selectionQuote === quote && prev.selectionPage === page ? prev : { ...prev, selectionQuote: quote, selectionPage: page }))
    },
    clearSelection() {
      handle.update((prev) => (prev.selectionQuote === null ? prev : { ...prev, selectionQuote: null }))
    },
    setPageText(page: number, text: string) {
      handle.update((prev) => (prev.pageTextNum === page && prev.pageText === text ? prev : { ...prev, pageText: text, pageTextNum: page }))
    },
    setTotalPages(count: number) {
      handle.update((prev) => (prev.totalPages === count ? prev : { ...prev, totalPages: count }))
    },
    refresh() {
      const state = handle.getSnapshot()
      if (state.root === '') return
      void ensureDir(state.root, '')
    },
    async reloadDir(rel: string) {
      const state = handle.getSnapshot()
      if (state.root === '') return
      // Drop the cached listing (and any expanded subtree) so ensureDir refetches.
      handle.update((prev) => {
        const dirs = dropSubtree(prev.dirs, rel)
        return { ...prev, dirs, loading: prev.loading.filter((item) => item !== rel) }
      })
      void ensureDir(state.root, rel)
    },
    async syncReview(dir: string) {
      const state = handle.getSnapshot()
      if (state.root === '') return null
      const result = await api.reviewSync(state.root, dir)
      if (!result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev))
        return null
      }
      // The index file itself may have just been created: refresh its listing.
      this.reloadDir(dir)
      return result.value
    },
    async moveFile(rel: string, dstDir: string) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return false
      const result = await api.move(state.root, rel, dstDir)
      if (!result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev))
        return false
      }
      this.reloadDir(srcDirOf(rel))
      this.reloadDir(srcDirOf(dstDir))
      // If the moved file was open, follow it to its new path.
      if (state.selected === rel) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, selected: result.value.path, selectedName: basenameOf(result.value.path) } : prev))
      }
      return true
    },
    async copyFile(rel: string, dstDir: string) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return false
      const result = await api.copy(state.root, rel, dstDir)
      if (!result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev))
        return false
      }
      this.reloadDir(srcDirOf(dstDir))
      return true
    },
    async promoteFile(rel: string) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return false
      const result = await api.promote(state.root, rel)
      if (!result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev))
        return false
      }
      // The source always lives under tmp/ ('' = tmp listing), and the target
      // under 正式/; refresh both, then follow an open PDF to its new path.
      this.reloadDir(srcDirOf(rel))
      this.reloadDir('正式')
      if (state.selected === rel) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, selected: result.value.path, selectedName: basenameOf(result.value.path) } : prev))
      }
      return true
    },
    async trashFile(rel: string) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return false
      const result = await api.remove(state.root, rel)
      if (!result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev))
        return false
      }
      this.reloadDir(srcDirOf(rel))
      if (state.selected === rel) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, selected: null, selectedName: '', annotations: [], docVersion: prev.docVersion + 1 } : prev))
      }
      return true
    },
    async purgeFile(rel: string) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return false
      const result = await api.expunge(state.root, rel)
      if (!result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev))
        return false
      }
      this.reloadDir(srcDirOf(rel))
      if (state.selected === rel) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, selected: null, selectedName: '', annotations: [], docVersion: prev.docVersion + 1 } : prev))
      }
      return true
    },
    async saveMarkdown(rel: string, content: string) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return false
      const result = await api.writeMarkdown(state.root, rel, content)
      if (!result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev))
        return false
      }
      // Force the markdown stage to reload the saved text on refresh.
      handle.update((prev) => (prev.root === state.root ? { ...prev, docVersion: prev.docVersion + 1 } : prev))
      return true
    },
    async markStatus(rel: string, status: ReaderReadStatus) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return
      handle.update((prev) => (prev.root === state.root ? {
        ...prev,
        progresses: { ...prev.progresses, [rel]: mergeProgress(prev.progresses[rel], rel, { status }) },
      } : prev))
      const result = await api.setProgress(state.root, rel, { status })
      if (result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, progresses: { ...prev.progresses, [rel]: result.value } } : prev))
      }
    },
    async toggleStar(rel: string) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return
      const nextStarred = !(state.progresses[rel]?.starred ?? false)
      handle.update((prev) => (prev.root === state.root ? {
        ...prev,
        progresses: { ...prev.progresses, [rel]: mergeProgress(prev.progresses[rel], rel, { starred: nextStarred }) },
      } : prev))
      const result = await api.setProgress(state.root, rel, { starred: nextStarred })
      if (result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, progresses: { ...prev.progresses, [rel]: result.value } } : prev))
      }
    },
    async toggleBacklog(rel: string) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return
      const nextBacklog = !(state.progresses[rel]?.backlog ?? false)
      handle.update((prev) => (prev.root === state.root ? {
        ...prev,
        progresses: { ...prev.progresses, [rel]: mergeProgress(prev.progresses[rel], rel, { backlog: nextBacklog }) },
      } : prev))
      const result = await api.setProgress(state.root, rel, { backlog: nextBacklog })
      if (result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, progresses: { ...prev.progresses, [rel]: result.value } } : prev))
      }
    },
    async savePage(rel: string, page: number) {
      const state = handle.getSnapshot()
      if (state.root === '' || rel === '') return
      handle.update((prev) => (prev.root === state.root ? {
        ...prev,
        progresses: { ...prev.progresses, [rel]: mergeProgress(prev.progresses[rel], rel, { page }) },
      } : prev))
      const result = await api.setProgress(state.root, rel, { page })
      if (result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, progresses: { ...prev.progresses, [rel]: result.value } } : prev))
      }
    },
    requestSimilar(title: string, mode: 'search' | 'precise' = 'search') {
      const current = handle.getSnapshot()
      if (current.similarSeed !== null && current.similarSeed.title === title && current.similarSeed.mode === mode) return
      handle.update((prev) => ({ ...prev, similarSeed: { title, mode, nonce: Date.now() } }))
    },
    claimSimilarSeed() {
      handle.update((prev) => (prev.similarSeed === null ? prev : { ...prev, similarSeed: null }))
    },
    compareOpen() {
      handle.update((prev) => (prev.compareRequest === null ? { ...prev, compareRequest: { nonce: Date.now() } } : prev))
    },
    toggleCompare(rel: string) {
      if (rel === '' || extOfRel(rel) !== 'pdf') return
      handle.update((prev) => {
        const already = prev.compareSet.includes(rel)
        if (already) return { ...prev, compareSet: prev.compareSet.filter((item) => item !== rel) }
        if (prev.compareSet.length >= 4) return prev
        return { ...prev, compareSet: [...prev.compareSet, rel] }
      })
    },
    clearCompare() {
      handle.update((prev) => (prev.compareSet.length === 0 && !prev.compareMode ? prev : { ...prev, compareSet: [], compareMode: false }))
    },
    setCompareMode(on: boolean) {
      handle.update((prev) => (prev.compareMode === on ? prev : { ...prev, compareMode: on }))
    },
    requestCompare() {
      handle.update((prev) => ({ ...prev, compareRequest: { nonce: Date.now() } }))
    },
    claimCompareRequest() {
      handle.update((prev) => (prev.compareRequest === null ? prev : { ...prev, compareRequest: null }))
    },
    async exportNotes() {
      const state = handle.getSnapshot()
      if (state.root === '' || state.selected === null) return { ok: false }
      const result = await api.exportAnnotations(state.root, state.selected)
      if (!result.ok) {
        handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev))
        return { ok: false }
      }
      // The new sidecar should appear in the library tree right away.
      this.reloadDir(srcDirOf(state.selected))
      return { ok: true, file: result.value.file }
    },
    jumpToAnnotation(id: string, page: number) {
      handle.update((prev) => ({ ...prev, jump: { id, page, nonce: Date.now() } }))
    },
    clearJump() {
      handle.update((prev) => (prev.jump === null ? prev : { ...prev, jump: null }))
    },
    goToPage(page: number) {
      const state = handle.getSnapshot()
      if (state.gotoPage !== null && state.gotoPage.page === page) return
      handle.update((prev) => ({ ...prev, gotoPage: { page, nonce: Date.now() } }))
    },
    clearGotoPage() {
      handle.update((prev) => (prev.gotoPage === null ? prev : { ...prev, gotoPage: null }))
    },
    focusSearch(page: number, keyword: string, occurrence: number) {
      handle.update((prev) => ({ ...prev, searchFocus: { page, keyword, occurrence, nonce: Date.now() } }))
    },
    clearSearchFocus() {
      handle.update((prev) => (prev.searchFocus === null ? prev : { ...prev, searchFocus: null }))
    },
  })
  return store
}

// ─── panel open controller ──────────────────────────────────────────────────

/** Open/close state of the reader floating view. */
export interface OpenState {
  open: boolean
}

/** Controller toggling the reader view from the sidebar entry. */
export interface OpenController extends StateHandle<OpenState> {
  toggle: () => void
  open: () => void
  close: () => void
}

/** Create the reader open controller (starts closed). */
export function createOpenController(): OpenController {
  const handle = createState<OpenState>({ open: false })
  return Object.assign(handle, {
    toggle() { handle.update((prev) => ({ open: !prev.open })) },
    open() { handle.update((prev) => (prev.open ? prev : { open: true })) },
    close() { handle.update((prev) => (prev.open ? { open: false } : prev)) },
  })
}