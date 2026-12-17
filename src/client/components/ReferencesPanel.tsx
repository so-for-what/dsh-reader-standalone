/**
 * References panel: shows the parsed reference list of the open PDF, plus a
 * “cited by” tab tracking downstream — who cites this paper. Beyond browsing,
 * the references tab lets you:
 *   - 快速筛选: a live filter box narrows the list by title / author / venue
 *     / year so the handful of refs relevant to you surface instantly;
 *   - 下载: entries carrying an arXiv id can be downloaded straight into
 *     library/tmp/ (same naming convention as find-papers);
 *   - 在线打开 / 复制 BibTeX / 找相似: Scholar search, deterministic BibTeX,
 *     and feeding a title into the recommender, as before.
 * The cited-by tab answers “who cites this paper”:
 *   - 库内被引: free / offline — reverse edges of the in-library citation
 *     graph (the citing paper's reference text matched this title), each row
 *     opens the citing PDF in the reader;
 *   - 全网被引: optional / networked — an OpenAlex lookup (free, no key)
 *     locates this paper by title (confidence-checked) and lists the open-web
 *     works that cite it, each row opens online or seeds “find papers”.
 * When no "References" heading is found (scanned / unstructured PDFs) the host
 * still recovers a numbered list via a fallback heuristic and the panel says
 * which mode it used.
 * @module dsh-reader/client/components/ReferencesPanel
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import { arxivIdIn, entryLink, referenceMatchesFilter, scholarSearchUrl, toBibtex, type ReferenceEntry, type ReferenceList } from '../../core/references.ts'
import type { CitedByLibraryItem, CitedByOnlineItem } from '../../core/citations.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'

export interface ReferencesPanelProps {
  store: LibraryStore
  /** The rel path of the open PDF. */
  pdf: string
  onClose: () => void
}

/** Which sub-view of the panel is active. */
type RefsTab = 'refs' | 'cited'

/** The open PDF's reference list + cited-by, one action button set per entry. */
export function ReferencesPanel({ store, pdf, onClose }: ReferencesPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [tab, setTab] = useState<RefsTab>('refs')
  const [list, setList] = useState<ReferenceList | null>(null)
  const [filter, setFilter] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [saved, setSaved] = useState<Record<number, { path: string }>>({})
  const [skipped, setSkipped] = useState<Record<number, string>>({})
  const dialogSizing = useDialogSizing('dsh-reader:references-dialog-size')

  useEffect(() => {
    let cancelled = false
    if (state.root === '' || pdf === '') return undefined
    void new ReaderApi().references(state.root, pdf).then((result) => {
      if (cancelled) return
      if (result.ok) setList(result.value)
      else setError(result.error.message)
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
    })
    return () => { cancelled = true }
  }, [state.root, pdf])

  const copyBibtex = useCallback((entry: ReferenceEntry): void => {
    void navigator.clipboard?.writeText(toBibtex(entry)).then(() => {
      setCopied(entry.raw.slice(0, 40))
      window.setTimeout(() => setCopied(null), 1500)
    })
  }, [])

  const seedSimilar = useCallback((entry: ReferenceEntry): void => {
    // “加入找文章”: seed the recommender from one exact citation title. The
    // target is precise (one / a few papers), so it runs in 'precise' mode:
    // a single round, no translation, and richer per-candidate notes.
    const title = entry.title !== '' ? entry.title : entry.raw
    store.requestSimilar(title, 'precise')
  }, [store])

  const download = useCallback(async (entry: ReferenceEntry): Promise<void> => {
    if (state.root === '' || downloading) return
    setDownloading(true)
    setError(null)
    try {
      const result = await new ReaderApi().downloadReference(state.root, entry)
      if (!result.ok) {
        setError(result.error.message)
      } else if (result.value.downloadedPath !== null) {
        setSaved((prev) => ({ ...prev, [entry.index]: { path: result.value.downloadedPath as string } }))
        setSkipped((prev) => { const next = { ...prev }; delete next[entry.index]; return next })
      } else if (result.value.skippedReason !== null && result.value.skippedReason !== 'no-arxiv-id') {
        setSkipped((prev) => ({ ...prev, [entry.index]: result.value.skippedReason as string }))
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setDownloading(false)
    }
  }, [state.root, downloading])

  const openDownloaded = useCallback((path: string): void => {
    store.openPdf(path)
  }, [store])

  const entries = list?.entries ?? []
  const filtered = filter === '' ? entries : entries.filter((entry) => referenceMatchesFilter(entry, filter))

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.referencesDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('refs.title')}</span>
          <span className={css.aiHeaderActions}>
            <button type="button" className={css.aiModeBtn} onClick={() => setTab('refs')}>{t('refs.tabRefs')}</button>
            <button type="button" className={css.aiModeBtn} onClick={() => setTab('cited')}>{t('refs.tabCited')}</button>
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
        {error !== null && <div className={css.aiError}>{error}</div>}
        {tab === 'refs' && (
          <>
            {list === null && error === null && <div className={css.notesEmpty}>{t('tree.loading')}</div>}
            {list !== null && entries.length === 0 && (
              <div className={css.notesEmpty}>
                {list.found === 'none' ? t('refs.emptyScanned') : t('refs.empty')}
              </div>
            )}
            {list !== null && entries.length > 0 && (
              <div className={css.refsBody}>
                {list.found === 'like' && <div className={css.refsFallbackHint}>{t('refs.fallbackHint')}</div>}
                <div className={css.aiMdHint}>{t('refs.hint')}</div>
                <input
                  className={css.searchInput}
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder={t('refs.filterPlaceholder')}
                  spellCheck={false}
                />
                <div className={css.refsCount}>
                  {fill(t('refs.count'), { total: entries.length, shown: filtered.length })}
                </div>
                {filtered.length === 0 && filter !== '' && <div className={css.notesEmpty}>{fill(t('refs.noMatch'), { q: filter })}</div>}
                {filtered.map((entry) => {
                  const id = arxivIdIn(entry.raw)
                  const link = entryLink(entry.raw)
                  const shownTitle = entry.title !== '' ? entry.title : entry.raw.slice(0, 120)
                  const savedPath = saved[entry.index]
                  const skipReason = skipped[entry.index]
                  return (
                    <div key={`${entry.index}-${entry.raw.slice(0, 40)}`} className={css.refsItem}>
                      <div className={css.refsItemMeta}>
                        <span className={css.refsIndex}>[{entry.index}]</span>
                        {entry.authors !== '' && <span>{entry.authors}{entry.year !== '' ? `, ${entry.year}` : ''}</span>}
                        {entry.venue !== '' && <span className={css.refsVenue}>{entry.venue}</span>}
                      </div>
                      <div className={css.refsItemTitle}>{shownTitle}</div>
                      <div className={css.aiBar}>
                        {link !== '' && (
                          <a className={css.recommendOpen} href={link} target="_blank" rel="noreferrer">
                            {t('refs.openLink')}
                          </a>
                        )}
                        <a className={css.recommendOpen} href={scholarSearchUrl(shownTitle)} target="_blank" rel="noreferrer">
                          {t('refs.searchOnline')}
                        </a>
                        {id !== '' && (
                          <a className={css.recommendOpen} href={`https://arxiv.org/abs/${id}`} target="_blank" rel="noreferrer">
                            {t('refs.arxiv')}
                          </a>
                        )}
                        {savedPath !== undefined ? (
                          <button type="button" className={css.pageBtn} onClick={() => openDownloaded(savedPath.path)}>
                            {t('recommend.saved')}: {savedPath.path}
                          </button>
                        ) : id !== '' ? (
                          <button type="button" className={css.pageBtn} disabled={downloading} onClick={() => void download(entry)}>
                            {downloading ? t('recommend.downloading') : t('refs.download')}
                          </button>
                        ) : null}
                        {skipReason !== undefined && <span className={css.recommendSkipped}>{skipReason}</span>}
                        <button type="button" className={css.pageBtn} onClick={() => copyBibtex(entry)}>
                          {copied === entry.raw.slice(0, 40) ? t('ai.copied') : t('refs.copyBibtex')}
                        </button>
                        <button type="button" className={css.pageBtn} onClick={() => seedSimilar(entry)}>
                          {t('refs.seedSimilar')}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
        {tab === 'cited' && <CitedByView store={store} pdf={pdf} />}
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}

/** The cited-by (downstream) tab: who cites this paper. */
function CitedByView({ store, pdf }: { store: LibraryStore; pdf: string }): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [library, setLibrary] = useState<CitedByLibraryItem[] | null>(null)
  const [online, setOnline] = useState<{ located: CitedByOnlineItem | null; items: CitedByOnlineItem[] } | null>(null)
  const [querying, setQuerying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [title, setTitle] = useState(defaultTitleOf(pdf))

  // In-library reverse citations load automatically (free / offline).
  useEffect(() => {
    let cancelled = false
    if (state.root === '') return undefined
    void new ReaderApi().citedByLibrary(state.root, pdf).then((result) => {
      if (cancelled) return
      if (result.ok) setLibrary(result.value.items)
      else setError(result.error.message)
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
    })
    return () => { cancelled = true }
  }, [state.root, pdf])

  const runOnline = useCallback(async (query: string): Promise<void> => {
    if (state.root === '' || query.trim() === '' || querying) return
    setQuerying(true)
    setError(null)
    setOnline(null)
    try {
      const result = await new ReaderApi().citedByOnline(state.root, query)
      if (result.ok) setOnline(result.value)
      else setError(`${t('cited.onlineError')}: ${result.error.message}`)
    } catch (caught) {
      setError(`${t('cited.onlineError')}: ${caught instanceof Error ? caught.message : String(caught)}`)
    } finally {
      setQuerying(false)
    }
  }, [state.root, querying])

  const openPdf = useCallback((rel: string): void => {
    store.openPdf(rel)
  }, [store])

  const seedSimilar = useCallback((item: CitedByOnlineItem): void => {
    store.requestSimilar(item.title, 'precise')
  }, [store])

  return (
    <div className={css.refsBody}>
      <div className={css.aiMdHint}>{t('cited.libraryHint')}</div>
      <div className={css.refsCount}>
        {fill(t('cited.libraryTitle'), { n: library === null ? '…' : library.length })}
      </div>
      {library === null && error === null && <div className={css.notesEmpty}>{t('tree.loading')}</div>}
      {library !== null && library.length === 0 && <div className={css.notesEmpty}>{t('cited.libraryEmpty')}</div>}
      {library !== null && library.length > 0 && library.map((item) => (
        <button key={item.rel} type="button" className={css.citedLibItem} onClick={() => openPdf(item.rel)}>
          <div className={css.refsItemTitle}>{item.title}</div>
          {item.via !== undefined && item.via !== '' && <div className={css.refsItemMeta}>{item.via.slice(0, 160)}</div>}
        </button>
      ))}

      <div className={css.citedOnlineHead}>
        <span>{t('cited.onlineTitle')}</span>
        <span className={css.aiMdHint}>{t('cited.onlineHint')}</span>
      </div>
      <div className={css.aiBar}>
        <input
          className={css.searchInput}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={t('cited.queryPlaceholder')}
          spellCheck={false}
        />
        <button type="button" className={css.pageBtn} disabled={querying} onClick={() => void runOnline(title)}>
          {querying ? t('cited.querying') : t('cited.autoQuery')}
        </button>
      </div>
      {online !== null && (
        online.located !== null ? (
          <>
            <div className={css.refsCount}>
              {fill(t('cited.queried'), { located: online.located.title, n: online.items.length })}
            </div>
            {online.items.length === 0 && <div className={css.notesEmpty}>{t('cited.empty')}</div>}
            {online.items.map((item) => (
              <div key={item.openalexId} className={css.refsItem}>
                <div className={css.refsItemMeta}>
                  <span>{item.year !== '' ? fill(t('cited.yearPrefix'), { year: item.year }) : ''}</span>
                  {item.citedByCount !== '' && <span className={css.refsVenue}>{fill(t('cited.citedByCount'), { n: item.citedByCount })}</span>}
                </div>
                <div className={css.refsItemTitle}>{item.title}</div>
                <div className={css.aiBar}>
                  {(item.doi !== '' || item.url !== '') && (
                    <a className={css.recommendOpen} href={item.doi !== '' ? item.doi : item.url} target="_blank" rel="noreferrer">
                      {t('cited.openOnline')}
                    </a>
                  )}
                  <button type="button" className={css.pageBtn} onClick={() => seedSimilar(item)}>
                    {t('cited.seedSimilar')}
                  </button>
                </div>
              </div>
            ))}
          </>
        ) : (
          <div className={css.notesEmpty}>{t('cited.notFound')}</div>
        )
      )}
    </div>
  )
}

/** Default OpenAlex query title: the PDF basename without extension. */
function defaultTitleOf(pdf: string): string {
  const base = pdf.split('/').pop() ?? pdf
  return base.replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').trim()
}
