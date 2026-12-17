/**
 * Notes-by-article view: a floating panel that aggregates every markdown note
 * in the library (`<article>.summary.md`, `<article>.annotations.md`, and
 * same-dir `评价.md`) under its article, plus unlinked notes. Clicking an
 * article or a note opens it in the reader stage. Pure client-side — it scans
 * the library recursively (reusing the list route) and groups by filename
 * conventions, no new host endpoint.
 * @module dsh-reader/client/components/NotesOverviewPanel
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import { collectLibraryFiles, groupNotesByArticle, type NotesOverview, type OverviewFile } from '../notes-overview.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'

export interface NotesOverviewPanelProps {
  store: LibraryStore
  onClose: () => void
}

/** Notes grouped by their article, in a resizable/fullscreen floating panel. */
export function NotesOverviewPanel({ store, onClose }: NotesOverviewPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [overview, setOverview] = useState<NotesOverview | null>(null)
  const [scanning, setScanning] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const dialogSizing = useDialogSizing('dsh-reader:notes-overview-dialog-size')

  useEffect(() => {
    let cancelled = false
    const scan = async (): Promise<void> => {
      if (state.root === '') return
      setScanning(true)
      setError(null)
      try {
        const files = await collectLibraryFiles(new ReaderApi(), state.root, '')
        if (cancelled) return
        setOverview(groupNotesByArticle(files))
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
      } finally {
        if (!cancelled) setScanning(false)
      }
    }
    void scan()
    return () => { cancelled = true }
  }, [state.root])

  const openEntry = (rel: string): void => {
    store.openPdf(rel)
    onClose()
  }

  const articles = overview?.groups.length ?? 0
  const notesCount = (overview?.groups.reduce((sum, group) => sum + group.notes.length, 0) ?? 0) + (overview?.orphans.length ?? 0)
  const progress = (rel: string): { status?: string; starred?: boolean } | undefined => state.progresses[rel]

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.notesDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('notes.title')}</span>
          <span className={css.aiHeaderActions}>
            <button
              type="button"
              className={css.aiClose}
              onClick={dialogSizing.toggleFullscreen}
              title={dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint')}
            >
              {dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen')}
            </button>
            <button type="button" className={css.aiClose} onClick={onClose}>{t('ai.close')}</button>
          </span>
        </div>

        {overview !== null && (
          <div className={css.notesStats}>
            {fill(t('notes.articles'), { n: articles })}
            {' · '}
            {fill(t('notes.notes'), { n: notesCount })}
            {overview.orphans.length > 0 && ` · ${fill(t('notes.orphanCount'), { n: overview.orphans.length })}`}
          </div>
        )}

        {scanning && overview === null ? <div className={css.recommendEmpty}>{t('tree.loading')}</div> : null}
        {error !== null && <div className={css.aiError}>{error}</div>}

        {overview !== null && overview.groups.length === 0 && overview.orphans.length === 0 && (
          <div className={css.recommendEmpty}>{t('notes.none')}</div>
        )}

        {overview !== null && (overview.groups.length > 0 || overview.orphans.length > 0) && (
          <div className={css.notesBody}>
            {overview.groups.map((group) => {
              const articleProgress = progress(group.article.rel)
              return (
                <div key={group.article.rel} className={css.notesGroup}>
                  <button type="button" className={css.notesArticle} onClick={() => openEntry(group.article.rel)} title={t('notes.openArticle')}>
                    <span className={css.notesArticleName}>{group.article.name}</span>
                    {articleProgress?.status === 'reading' && <span className={css.treeBadgeReading}>{t('tree.statusReading')}</span>}
                    {articleProgress?.status === 'done' && <span className={css.treeBadgeDone}>{t('tree.statusDone')}</span>}
                    {articleProgress?.starred === true && <span className={css.treeBadgeStar}>{'★'}</span>}
                  </button>
                  {group.notes.map((note) => (
                    <button key={note.rel} type="button" className={css.notesRow} onClick={() => openEntry(note.rel)}>
                      <span className={css.notesCaret}>{'└'}</span>
                      <span className={css.notesRowName}>{note.name}</span>
                    </button>
                  ))}
                </div>
              )
            })}
            {overview.orphans.length > 0 && (
              <div className={css.notesGroup}>
                <div className={css.notesOrphanHead}>{t('notes.orphans')}</div>
                {overview.orphans.map((note) => (
                  <button key={note.rel} type="button" className={css.notesRow} onClick={() => openEntry(note.rel)}>
                    <span className={css.notesCaret}>{'·'}</span>
                    <span className={css.notesRowName}>{note.name}</span>
                    <span className={css.notesRowPath}>{note.rel}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}
