/**
 * Reading statistics panel: library scale, progress distribution, recent
 * activity, total annotations, and a topic distribution approximated by
 * top-level directories. Pure client-side — it scans the library, reads the
 * per-workspace progress records from the store, and fetches each PDF's
 * annotation count asynchronously (best effort, so the panel renders before
 * the counts land).
 * @module dsh-reader/client/components/StatsPanel
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import { collectLibraryFiles, type OverviewFile } from '../notes-overview.ts'
import { computeStats, type AnnotationCountMap, type LibraryStats } from '../stats.ts'
import { aggregateReadtime, type ReadtimeAggregate } from '../../core/readtime.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'

const COUNT_CONCURRENCY = 4

/** Round a millisecond duration to whole minutes for display. */
function minutes(ms: number): number {
  return Math.round(ms / 60_000)
}

/** Count annotations for every PDF with a small in-browser concurrency cap. */
async function countAnnotations(api: ReaderApi, cwd: string, pdfs: OverviewFile[]): Promise<AnnotationCountMap> {
  const counts: AnnotationCountMap = {}
  let cursor = 0
  const workers: Promise<void>[] = []
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= pdfs.length) return
      const pdf = pdfs[index]
      const result = await api.listAnnotations(cwd, pdf.rel)
      if (result.ok) counts[pdf.rel] = result.value.length
      else counts[pdf.rel] = 0
    }
  }
  for (let i = 0; i < Math.min(COUNT_CONCURRENCY, pdfs.length); i += 1) {
    workers.push(worker())
  }
  await Promise.all(workers)
  return counts
}

export interface StatsPanelProps {
  store: LibraryStore
  onClose: () => void
}

/** Reading statistics in a resizable/fullscreen floating panel. */
export function StatsPanel({ store, onClose }: StatsPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [stats, setStats] = useState<LibraryStats | null>(null)
  const [scanning, setScanning] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [readtime, setReadtime] = useState<ReadtimeAggregate | null>(null)
  const dialogSizing = useDialogSizing('dsh-reader:stats-dialog-size')

  useEffect(() => {
    let cancelled = false
    if (state.root === '') return undefined
    const api = new ReaderApi()
    const load = async (): Promise<void> => {
      setScanning(true)
      setError(null)
      try {
        // Both fetches are independent: reading-time records and the library
        // scan run once per open (or per root switch), in parallel.
        const filesPromise = collectLibraryFiles(api, state.root, '')
        const readtimePromise = api.readtimeList(state.root)
        const [files, readtimeResult] = await Promise.all([filesPromise, readtimePromise])
        if (cancelled) return
        if (readtimeResult.ok) {
          setReadtime(aggregateReadtime(readtimeResult.value.records, Date.now()))
        }
        const pdfs = files.filter((f) => /\.pdf$/i.test(f.name))
        const annotations = await countAnnotations(api, state.root, pdfs)
        if (cancelled) return
        // Latest progress snapshot (marking in the tree while open stays fresh
        // without re-scanning the library on every toggle).
        const progresses = store.getSnapshot().progresses
        const records = readtimeResult.ok ? readtimeResult.value.records : {}
        setStats(computeStats(files, progresses, annotations, records))
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
      } finally {
        if (!cancelled) setScanning(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [state.root, store])

  const total = (stats?.readDone ?? 0) + (stats?.readReading ?? 0) + (stats?.readTodo ?? 0)
  const doneRatio = total > 0 ? Math.round(((stats?.readDone ?? 0) / total) * 100) : 0

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.statsDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('stats.title')}</span>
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

        {scanning && stats === null ? <div className={css.recommendEmpty}>{t('tree.loading')}</div> : null}
        {error !== null && <div className={css.aiError}>{error}</div>}

        {stats !== null && (
          <div className={css.statsBody}>
            <div className={css.statsGrid}>
              <div className={css.statsCell}>
                <div className={css.statsValue}>{stats.pdfCount}</div>
                <div className={css.statsLabel}>{t('stats.papers')}</div>
              </div>
              <div className={css.statsCell}>
                <div className={css.statsValue}>{stats.noteCount}</div>
                <div className={css.statsLabel}>{t('stats.notes')}</div>
              </div>
              <div className={css.statsCell}>
                <div className={css.statsValue}>{stats.annotations}</div>
                <div className={css.statsLabel}>{t('stats.annotations')}</div>
              </div>
              <div className={css.statsCell}>
                <div className={css.statsValue}>{stats.starred}</div>
                <div className={css.statsLabel}>{t('stats.starred')}</div>
              </div>
            </div>

            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>
                {t('stats.readingProgress')}
                <span className={css.statsSub}>{fill(t('stats.doneRatio'), { n: doneRatio })}</span>
              </div>
              <div className={css.statsBarTrack}>
                <div className={css.statsBarDone} style={{ width: `${doneRatio}%` }} />
              </div>
              <div className={css.statsLegend}>
                <span>{fill(t('stats.done'), { n: stats.readDone })}</span>
                <span>{fill(t('stats.reading'), { n: stats.readReading })}</span>
                <span>{fill(t('stats.todo'), { n: stats.readTodo })}</span>
              </div>
            </div>

            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>{t('stats.recent')}</div>
              <div className={css.statsLegend}>
                <span>{fill(t('stats.recent7d'), { n: stats.readRecent7d })}</span>
                <span>{fill(t('stats.recent30d'), { n: stats.readRecent30d })}</span>
              </div>
            </div>

            {readtime !== null && (
              <div className={css.statsSection}>
                <div className={css.statsSectionTitle}>{t('stats.time')}</div>
                <div className={css.statsGridSmall}>
                  <div className={css.statsCellSmall}>
                    <div className={css.statsValue}>{minutes(readtime.todayMs)}</div>
                    <div className={css.statsLabel}>{t('stats.todayShort')}</div>
                  </div>
                  <div className={css.statsCellSmall}>
                    <div className={css.statsValue}>{minutes(readtime.weekMs)}</div>
                    <div className={css.statsLabel}>{t('stats.weekShort')}</div>
                  </div>
                  <div className={css.statsCellSmall}>
                    <div className={css.statsValue}>{minutes(readtime.monthMs)}</div>
                    <div className={css.statsLabel}>{t('stats.monthShort')}</div>
                  </div>
                  <div className={css.statsCellSmall}>
                    <div className={css.statsValue}>{minutes(readtime.yearMs)}</div>
                    <div className={css.statsLabel}>{t('stats.yearShort')}</div>
                  </div>
                  <div className={css.statsCellSmall}>
                    <div className={css.statsValue}>{minutes(readtime.totalMs)}</div>
                    <div className={css.statsLabel}>{t('stats.totalShort')}</div>
                  </div>
                </div>
                <div className={css.statsSub}>{t('stats.timePolicy')}</div>
              </div>
            )}

            {stats.topDirs.length > 0 && (
              <div className={css.statsSection}>
                <div className={css.statsSectionTitle}>{t('stats.topics')}</div>
                {stats.topDirs.map(({ dir, count }) => (
                  <div key={dir} className={css.statsTopic}>
                    <span className={css.statsTopicName}>{dir}</span>
                    <span className={css.statsTopicCount}>{count}</span>
                  </div>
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
