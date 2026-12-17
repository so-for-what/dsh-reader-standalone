/**
 * Backlog panel: the to-read queue (feature G) — every file the user marked
 * "加入待读", ordered by when they added it (most recent last is kept as
 * insertion order). Row actions: open in the reader, mark finished, remove
 * from the queue. The header also shows today's active reading minutes, the
 * same measure the reader's "今日 N 分钟" badge uses.
 * @module dsh-reader/client/components/BacklogPanel
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import { aggregateReadtime, type ReadtimeRecord } from '../../core/readtime.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'
import type { ReaderProgress } from '../../core/types.ts'

export interface BacklogPanelProps {
  store: LibraryStore
  onClose: () => void
}

/** To-read queue + today's pace. */
export function BacklogPanel({ store, onClose }: BacklogPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [todayMinutes, setTodayMinutes] = useState(0)
  const dialogSizing = useDialogSizing('dsh-reader:backlog-dialog-size')

  useEffect(() => {
    if (state.root === '') return
    let cancelled = false
    void new ReaderApi().readtimeList(state.root).then((result) => {
      if (!cancelled && result.ok) {
        setTodayMinutes(Math.floor(aggregateReadtime(result.value.records, Date.now()).todayMs / 60_000))
      }
    })
    return () => { cancelled = true }
  }, [state.root])

  const backlog = Object.values(state.progresses)
    .filter((record): record is ReaderProgress => record.backlog === true)
    .sort((a, b) => a.updatedAt - b.updatedAt)

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.backlogDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('backlog.title')}</span>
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

        <div className={css.aiBar}>
          <span className={css.kbStats}>{fill(t('backlog.stats'), { n: backlog.length, min: todayMinutes })}</span>
        </div>

        <div className={css.backlogList}>
          {backlog.length === 0 && <div className={css.notesEmpty}>{t('backlog.empty')}</div>}
          {backlog.map((record) => {
            const name = record.rel.split('/').pop() ?? record.rel
            return (
              <div key={record.rel} className={css.backlogItem}>
                <div className={css.backlogItemMain}>
                  <span
                    className={css.backlogItemName}
                    title={record.rel}
                    onClick={() => store.openPdf(record.rel)}
                  >
                    {name}
                  </span>
                  <span className={css.backlogItemRel}>{record.rel}</span>
                  {record.status === 'done' && <span className={css.treeBadgeDone}>{t('tree.statusDone')}</span>}
                  {record.status === 'reading' && <span className={css.treeBadgeReading}>{t('tree.statusReading')}</span>}
                </div>
                <div className={css.backlogItemActions}>
                  <button type="button" className={css.pageBtn} onClick={() => store.openPdf(record.rel)}>{t('tree.open')}</button>
                  {record.status !== 'done' && (
                    <button type="button" className={css.pageBtn} onClick={() => void store.markStatus(record.rel, 'done')}>{t('tree.markDone')}</button>
                  )}
                  <button type="button" className={css.noteDelete} onClick={() => void store.toggleBacklog(record.rel)}>{t('backlog.remove')}</button>
                </div>
              </div>
            )
          })}
        </div>
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}
