/**
 * Library tree: recursive directory browser over the library store's cached
 * listings. Only directories and readable files (pdf + md) appear. Each row
 * carries a hover menu for in-library file management — move, copy, delete
 * (to the recycle bin) and permanent expunge (trash items only). Move/copy
 * pick a destination from a directory-tree picker fed by the store.
 * @module dsh-reader/client/components/LibraryTree
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { LibraryEntry } from '../../core/types.ts'
import type { LibraryStore } from '../store.ts'
import { t } from '../locales.ts'
import css from '../styles/reader.module.css'

/** The directory part of a rel path ('' at the library root). */
function dirOf(rel: string): string {
  const index = rel.lastIndexOf('/')
  return index > 0 ? rel.slice(0, index) : ''
}

/** Whether a file name is a PDF (articles carry a stable searchable title). */
function isPdfName(name: string): boolean {
  return /\.pdf$/i.test(name)
}

/** Turn a file name into a searchable article title. */
function titleFromName(name: string): string {
  return name.replace(/\.(pdf|md)$/i, '').replace(/[-_]+/g, ' ').trim()
}

/** A pending move/copy target selection for one entry. */
type PendingTarget = { op: 'move' | 'copy'; src: string } | null

/** One row (dir or file) plus its hover menu and target picker. */
function Row({ entry, depth, store }: { entry: LibraryEntry; depth: number; store: LibraryStore }): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const expanded = state.expanded.includes(entry.path)
  const selected = state.selected === entry.path
  const inTrash = entry.path.startsWith('.trash/')
  const inCompare = state.compareSet.includes(entry.path)
  const comparePickable = state.compareMode && entry.kind === 'file' && isPdfName(entry.name)

  const [menuOpen, setMenuOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Success feedback for the index sync (which changes no file in the tree, so
  // without a line of text the click would look like it did nothing).
  const [note, setNote] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingTarget>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  // Close the menu when clicking elsewhere.
  useEffect(() => {
    if (!menuOpen) return undefined
    const onDocClick = (event: MouseEvent): void => {
      const el = event.target
      if (el instanceof Element && menuRef.current !== null && menuRef.current.contains(el)) return
      setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [menuOpen])

  const onClick = (): void => {
    if (menuOpen) return
    if (comparePickable) {
      store.toggleCompare(entry.path)
      return
    }
    if (entry.kind === 'dir') store.toggleDir(entry.path)
    else store.openPdf(entry.path)
  }

  // Staging (tmp/) files — except the area's own README — can be promoted into
  // their own per-article folder under the formal archive with one click.
  const promotable = entry.kind === 'file' && entry.path.startsWith('tmp/') && !entry.name.toLowerCase().endsWith('readme.md')

  const closeMenu = (): void => {
    setMenuOpen(false)
    setError(null)
    setNote(null)
  }

  const run = async (op: () => Promise<boolean>): Promise<void> => {
    setError(null)
    setNote(null)
    const ok = await op()
    if (!ok) setError(state.annotationsError ?? t('tree.opFailed'))
    else closeMenu()
  }

  /**
   * Reconcile this directory's review index (正式/评价.md, tmp/待读清单.md).
   *
   * Stays out of `run` on purpose: the menu must report what the pass did
   * (added / dropped entries) instead of closing as if nothing happened.
   */
  const syncReview = async (): Promise<void> => {
    setError(null)
    setNote(null)
    const report = await store.syncReview(entry.path)
    if (report === null) {
      setError(state.annotationsError ?? t('tree.opFailed'))
      return
    }
    const synced = report.synced ?? 0
    // A pass that only copied verdicts between the two halves is still news —
    // it is exactly what the "why did my table not update" complaint was about.
    if (report.added.length === 0 && report.removed.length === 0 && synced === 0) {
      setNote(t('tree.reviewSyncedNone'))
      return
    }
    // The dictionary owns the wording; the counts are formatted here.
    setNote(t('tree.reviewSynced')
      .replace('{added}', String(report.added.length))
      .replace('{removed}', String(report.removed.length))
      .replace('{synced}', String(synced)))
  }

  const rowClass = [css.treeRow, selected ? css.treeRowSelected : ''].filter(Boolean).join(' ')

  // Reading progress of this file (status badge + star in the row).
  const progress = entry.kind === 'file' ? state.progresses[entry.path] : undefined

  return (
    <div className={css.treeRowWrap}>
      <div className={css.treeRowLine} style={{ paddingLeft: `${6 + depth * 14}px` }}>
        <button type="button" className={rowClass} onClick={onClick}>
          <span className={css.treeCaret}>{entry.kind === 'dir' ? (expanded ? 'v' : '>') : ''}</span>
          <span className={css.treeName}>{entry.name}</span>
          {progress !== undefined && progress.status === 'reading' && (
            <span className={css.treeBadgeReading} title={t('tree.statusReading')}>{t('tree.statusReading')}</span>
          )}
          {progress !== undefined && progress.status === 'done' && (
            <span className={css.treeBadgeDone} title={t('tree.statusDone')}>{t('tree.statusDone')}</span>
          )}
          {progress?.starred === true && (
            <span className={css.treeBadgeStar} title={t('tree.starTitle')}>{'★'}</span>
          )}
          {progress?.backlog === true && (
            <span className={css.treeBadgeBacklog} title={t('backlog.badgeTitle')}>{'待'}</span>
          )}
          {inCompare && (
            <span className={css.treeBadgeCompare} title={t('compare.inSet')}>{'[x]'}</span>
          )}
        </button>
        <button
          type="button"
          className={css.treeRowMenuBtn}
          title={t('tree.opMenu')}
          onClick={(event) => { event.stopPropagation(); setMenuOpen((prev) => !prev) }}
        >
          {'···'}
        </button>
      </div>

      {menuOpen && (
        <div className={css.treeMenu} ref={menuRef}>
          <div className={css.treeMenuHeader}>{entry.name}</div>
          {entry.kind === 'file' && (
            <button type="button" className={css.treeMenuItem} onClick={() => { store.openPdf(entry.path); closeMenu() }}>
              {t('tree.open')}
            </button>
          )}
          {entry.kind === 'file' && isPdfName(entry.name) && (
            <button
              type="button"
              className={css.treeMenuItem}
              onClick={() => { const title = titleFromName(entry.name); if (title !== '') store.requestSimilar(title); closeMenu() }}
            >
              {t('recommend.similar')}
            </button>
          )}
          {entry.kind === 'file' && progress?.status !== 'reading' && (
            <button type="button" className={css.treeMenuItem} onClick={() => void run(() => store.markStatus(entry.path, 'reading').then(() => true))}>
              {t('tree.markReading')}
            </button>
          )}
          {entry.kind === 'file' && progress?.status !== 'done' && (
            <button type="button" className={css.treeMenuItem} onClick={() => void run(() => store.markStatus(entry.path, 'done').then(() => true))}>
              {t('tree.markDone')}
            </button>
          )}
          {entry.kind === 'file' && (
            <button type="button" className={css.treeMenuItem} onClick={() => void run(() => store.toggleStar(entry.path).then(() => true))}>
              {progress?.starred === true ? t('tree.unstar') : t('tree.star')}
            </button>
          )}
          {entry.kind === 'file' && (
            <button type="button" className={css.treeMenuItem} onClick={() => void run(() => store.toggleBacklog(entry.path).then(() => true))}>
              {progress?.backlog === true ? t('backlog.remove') : t('backlog.add')}
            </button>
          )}
          {entry.kind === 'file' && isPdfName(entry.name) && (
            <button
              type="button"
              className={css.treeMenuItem}
              onClick={() => { store.toggleCompare(entry.path); closeMenu() }}
            >
              {inCompare ? t('compare.remove') : t('compare.add')}
            </button>
          )}
          {promotable && (
            <button type="button" className={css.treeMenuItem} onClick={() => void run(() => store.promoteFile(entry.path))}>
              {t('tree.promoteToFormal')}
            </button>
          )}
          {entry.kind === 'dir' && (
            <button type="button" className={css.treeMenuItem} onClick={() => void syncReview()}>
              {t('tree.syncReview')}
            </button>
          )}
          <button type="button" className={css.treeMenuItem} onClick={() => { setPending({ op: 'move', src: entry.path }); setMenuOpen(false) }}>
            {t('tree.move')}
          </button>
          <button type="button" className={css.treeMenuItem} onClick={() => { setPending({ op: 'copy', src: entry.path }); setMenuOpen(false) }}>
            {t('tree.copy')}
          </button>
          {inTrash
            ? (
              <button type="button" className={`${css.treeMenuItem} ${css.treeMenuDanger}`} onClick={() => void run(() => store.purgeFile(entry.path))}>
                {t('tree.expunge')}
              </button>
            )
            : (
              <button type="button" className={`${css.treeMenuItem} ${css.treeMenuDanger}`} onClick={() => void run(() => store.trashFile(entry.path))}>
                {t('tree.delete')}
              </button>
            )}
          {error !== null && <div className={css.treeMenuError}>{error}</div>}
          {note !== null && <div className={css.treeMenuNote}>{note}</div>}
        </div>
      )}
      {entry.kind === 'dir' && expanded && (
        (state.dirs[entry.path] ?? []).map((child) => (
          <Row key={child.path} entry={child} depth={depth + 1} store={store} />
        ))
      )}

      {pending !== null && (
        <TargetPicker
          store={store}
          title={pending.op === 'move' ? t('tree.pickMoveTarget') : t('tree.pickCopyTarget')}
          onPick={(target) => {
            const src = pending.src
            void run(() => pending.op === 'move'
              ? store.moveFile(src, target)
              : store.copyFile(src, target)).then(() => setPending(null))
          }}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  )
}

/** Directory-tree picker overlay (dirs only) for the move/copy destination. */
function TargetPicker({ store, title, onPick, onCancel }: {
  store: LibraryStore
  title: string
  onPick: (target: string) => void
  onCancel: () => void
}): JSX.Element {
  return (
    <div className={css.targetOverlay} onClick={onCancel}>
      <div className={css.targetBox} onClick={(event) => event.stopPropagation()}>
        <div className={css.targetHeader}>
          <span>{title}</span>
          <button type="button" className={css.targetClose} onClick={onCancel}>{t('note.cancel')}</button>
        </div>
        <div className={css.targetPicks}>
          <TargetDirTree store={store} parent="" depth={0} onPick={onPick} />
        </div>
      </div>
    </div>
  )
}

/** Recursive directory renderer for the target picker. */
function TargetDirTree({ store, parent, depth, onPick }: {
  store: LibraryStore
  parent: string
  depth: number
  onPick: (target: string) => void
}): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [open, setOpen] = useState(parent === '')
  const dirs = state.dirs[parent]

  useEffect(() => {
    if (open && dirs === undefined) {
      void store.reloadDir(parent)
    }
  }, [open, dirs, parent, store])

  const children = (dirs ?? []).filter((entry) => entry.kind === 'dir')

  return (
    <div>
      <div className={css.targetDirRow} style={{ paddingLeft: `${4 + depth * 16}px` }}>
        <button type="button" className={css.targetDirBtn} onClick={() => setOpen((prev) => !prev)}>
          <span className={css.treeCaret}>{open ? 'v' : '>'}</span>
          <span className={css.treeName}>{parent === '' ? t('tree.libraryRoot') : basename(parent)}</span>
        </button>
        <button type="button" className={css.targetPickBtn} onClick={() => onPick(parent)}>{t('tree.pickHere')}</button>
      </div>
      {open && children.map((child) => (
        <TargetDirTree key={child.path} store={store} parent={child.path} depth={depth + 1} onPick={onPick} />
      ))}
    </div>
  )
}

/** Basename of a rel dir path. */
function basename(rel: string): string {
  const index = rel.lastIndexOf('/')
  return index >= 0 ? rel.slice(index + 1) : rel
}

/** The library tree plus its loading/empty states. */
export function LibraryTree({ store }: { store: LibraryStore }): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const rootEntries = state.dirs['']

  // No workspace at all: `ensureDir` never runs, so the tree would sit on
  // “loading” forever. Say what is actually missing instead.
  if (state.root === '') {
    return <div className={css.treeEmpty}>{t('view.noWorkspace')}</div>
  }
  if (state.missing) {
    return <div className={css.treeEmpty}>{t('view.libraryMissing')}</div>
  }
  if (rootEntries === undefined) {
    return <div className={css.treeEmpty}>{t('tree.loading')}</div>
  }
  if (rootEntries.length === 0) {
    return <div className={css.treeEmpty}>{t('view.empty')}</div>
  }
  const compareReady = state.compareSet.length >= 2
  return (
    <div>
      <div className={css.compareBar}>
        <label className={css.recommendCheck}>
          <input
            type="checkbox"
            checked={state.compareMode}
            onChange={(event) => store.setCompareMode(event.target.checked)}
          />
          <span>{t('compare.pickMode')}</span>
        </label>
        <span className={css.compareCount}>{state.compareSet.length}/4</span>
        <button
          type="button"
          className={`${css.pageBtn} ${css.compareGoBtn}`}
          disabled={!compareReady}
          onClick={() => store.requestCompare()}
        >
          {t('compare.start')}
        </button>
        {state.compareSet.length > 0 && (
          <button type="button" className={css.pageBtn} onClick={() => store.clearCompare()}>
            {t('compare.clear')}
          </button>
        )}
      </div>
      {rootEntries.map((entry) => (
        <Row key={entry.path} entry={entry} depth={0} store={store} />
      ))}
    </div>
  )
}
