/**
 * Whole-library content search: a search box living at the top of the library
 * tree. Type a description or a few keywords ("大概内容") to search every
 * readable file under the current workspace's `library/` (PDFs + markdown
 * notes). Results open the article and jump to the matching page.
 *
 * The host streams SSE frames: progress while the per-workspace index is
 * lazily built (text extraction + optional AI summaries), then the ranked
 * hits. The AI layer (per-article summaries + a query-time rerank) is on by
 * default and can be toggled off here; the base keyword + character-vector
 * ranking works without it.
 * @module dsh-reader/client/components/LibrarySearch
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import type { LibrarySearchHit, ModelOption } from '../../core/types.ts'
import type { LibraryStore } from '../store.ts'
import { t } from '../locales.ts'
import css from '../styles/reader.module.css'

const MODE_KEY_SEP = '\u0000'

/** Pick the model the search AI layer uses, mirroring the AI sidebar default. */
function preferredModelKey(list: readonly ModelOption[]): string {
  if (list.length === 0) return ''
  const exact = list.find((model) => model.id === 'deepseek-v4-flash-ascend')
  if (exact !== undefined) return `${exact.provider}${MODE_KEY_SEP}${exact.id}`
  const ascend = list.find((model) => model.id.includes('ascend') && !model.id.endsWith('ascend1'))
  if (ascend !== undefined) return `${ascend.provider}${MODE_KEY_SEP}${ascend.id}`
  return `${list[0].provider}${MODE_KEY_SEP}${list[0].id}`
}

/** Whole-library content search widget for the library tree header. */
export function LibrarySearch({ store }: { store: LibraryStore }): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [query, setQuery] = useState('')
  const [useAi, setUseAi] = useState(true)
  const [modelKey, setModelKey] = useState('')
  const [hits, setHits] = useState<LibrarySearchHit[] | null>(null)
  const [status, setStatus] = useState<'idle' | 'searching' | 'building' | 'done' | 'error'>('idle')
  const [progress, setProgress] = useState('')
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    let cancelled = false
    void new ReaderApi().listModels().then((list) => {
      if (!cancelled) setModelKey(preferredModelKey(list))
    })
    return () => { cancelled = true }
  }, [])

  // A workspace switch invalidates results and pending work.
  useEffect(() => {
    abortRef.current?.abort()
    setHits(null)
    setStatus('idle')
    setError(null)
    setProgress('')
  }, [state.root, store])

  const run = useCallback(async (): Promise<void> => {
    const q = query.trim()
    if (q === '' || state.root === '' || modelKey === '') return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const sep = modelKey.indexOf(MODE_KEY_SEP)
    const provider = modelKey.slice(0, sep)
    const model = modelKey.slice(sep + 1)
    setStatus('searching')
    setHits(null)
    setError(null)
    setProgress('')
    try {
      for await (const event of new ReaderApi().searchLibrary({ cwd: state.root, query: q, useAi, provider, model }, controller.signal)) {
        if (event == null) continue
        if (event.kind === 'progress') {
          setStatus('building')
          setProgress(event.message)
        } else if (event.kind === 'result') {
          setHits(event.result.hits)
          setStatus('done')
        } else if (event.kind === 'error') {
          setError(event.message)
          setStatus('error')
        }
      }
    } catch (caught) {
      if (!controller.signal.aborted) {
        setError(caught instanceof Error ? caught.message : String(caught))
        setStatus('error')
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null
    }
  }, [query, state.root, modelKey, useAi])

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    void run()
  }

  /** Open a hit and, for PDFs, jump to its first matching page. */
  const openHit = useCallback((hit: LibrarySearchHit): void => {
    store.openPdf(hit.rel)
    const first = hit.matchedPages[0]
    if (hit.kind === 'pdf' && first !== undefined && first.page > 0) {
      store.goToPage(first.page)
    }
  }, [store])

  return (
    <div className={css.searchLib}>
      <div className={css.searchLibRow}>
        <input
          className={css.searchLibInput}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('searchLib.placeholder')}
          spellCheck={false}
        />
        <button
          type="button"
          className={css.searchLibBtn}
          disabled={status === 'searching' || query.trim() === '' || modelKey === ''}
          onClick={() => void run()}
        >
          {status === 'searching' ? t('searchLib.searching') : t('searchLib.search')}
        </button>
      </div>
      <label className={css.searchLibAiRow}>
        <input type="checkbox" checked={useAi} onChange={(event) => setUseAi(event.target.checked)} />
        <span>{t('searchLib.aiLabel')}</span>
      </label>

      {status === 'building' && <div className={css.searchLibProgress}>{progress || t('searchLib.building')}</div>}
      {error !== null && <div className={css.searchLibError}>{error}</div>}

      {status === 'done' && (hits === null || hits.length === 0
        ? <div className={css.searchLibEmpty}>{t('searchLib.noMatch')}</div>
        : (
          <div className={css.searchLibResults}>
            {hits.map((hit) => (
              <button key={hit.rel} type="button" className={css.searchLibHit} onClick={() => openHit(hit)}>
                <div className={css.searchLibHitHead}>
                  <span className={css.searchLibBadge}>{hit.kind === 'pdf' ? 'PDF' : 'MD'}</span>
                  <span className={css.searchLibTitle}>{hit.title}</span>
                  {hit.aiRanked && <span className={css.searchLibAiTag}>AI</span>}
                </div>
                {hit.aiNote !== undefined && hit.aiNote !== '' && <div className={css.searchLibNote}>{hit.aiNote}</div>}
                {hit.summary !== undefined && hit.summary !== '' && <div className={css.searchLibSummary}>{hit.summary}</div>}
                {hit.matchedPages.map((match, index) => (
                  <div key={index} className={css.searchLibSnippet}>
                    {match.page > 0 ? `P${match.page} · ` : ''}{match.snippet}
                  </div>
                ))}
              </button>
            ))}
          </div>
        ))}
    </div>
  )
}
