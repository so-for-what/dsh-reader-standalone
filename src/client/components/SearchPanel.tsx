/**
 * Full-text search panel: queries the host-extracted text of the whole PDF
 * (the same /dsh-reader/text route the AI sidebar uses) and lists every match
 * with a short context snippet and its page. Clicking a result (or the
 * previous / next buttons) focuses the hit through the store's `focusSearch`:
 * the stage jumps to the page and highlights the keyword, so navigating a deep
 * paper feels like the browser's find-in-page. The panel stays open while you
 * walk through the hits.
 * @module dsh-reader/client/components/SearchPanel
 */

import { useCallback, useState } from 'react'
import { ReaderApi } from '../api.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'

/** One search hit with its page and trimmed context. */
interface SearchHit {
  /** 1-based page number the hit lives on. */
  page: number
  /** Case-preserving original page text slice around the hit. */
  before: string
  hit: string
  after: string
}

/** Clip a context window around a hit, trimming on word boundaries. */
function clip(text: string, start: number, end: number, radius = 48): { before: string; hit: string; after: string } {
  const left = Math.max(0, start - radius)
  const right = Math.min(text.length, end + radius)
  let before = text.slice(left, start)
  let after = text.slice(end, right)
  if (left > 0) before = `…${before}`
  if (right < text.length) after = `${after}…`
  return { before, hit: text.slice(start, end), after }
}

/** Case-insensitive full-text search over the page-splitted plain text. */
function matchAll(pageText: string, needle: string): SearchHit[] {
  const lower = pageText.toLowerCase()
  const key = needle.toLowerCase()
  const hits: SearchHit[] = []
  let index = 0
  while (index < lower.length) {
    const at = lower.indexOf(key, index)
    if (at === -1) break
    const { before, hit, after } = clip(pageText, at, at + needle.length)
    hits.push({ page: 0, before, hit, after })
    index = at + needle.length
  }
  return hits
}

/** Split the host extraction (`--- Page N ---` blocks) into per-page text. */
function splitPageBlocks(fullText: string): Array<{ page: number; text: string }> {
  const blocks: Array<{ page: number; text: string }> = []
  const matcher = /--- Page (\d+) ---/g
  let lastMatch: RegExpExecArray | null = null
  let lastIndex = 0
  let scan: RegExpExecArray | null
  while ((scan = matcher.exec(fullText)) !== null) {
    if (lastMatch !== null) {
      const body = fullText.slice(lastIndex, scan.index).trim()
      blocks.push({ page: Number(lastMatch[1]), text: body })
    }
    lastMatch = scan
    lastIndex = matcher.lastIndex
  }
  if (lastMatch !== null) {
    const body = fullText.slice(lastIndex).trim()
    blocks.push({ page: Number(lastMatch[1]), text: body })
  }
  return blocks
}

export interface SearchPanelProps {
  store: LibraryStore
  totalPages: number
  onClose: () => void
}

/** The full-text search overlay. */
export function SearchPanel({ store, totalPages, onClose }: SearchPanelProps): JSX.Element {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [searching, setSearching] = useState(false)
  const [failed, setFailed] = useState(false)

  const run = useCallback(async (): Promise<void> => {
    const keyword = query.trim()
    if (keyword === '') return
    const snapshot = store.getSnapshot()
    if (snapshot.root === '' || snapshot.selected === null) return
    setSearching(true)
    setFailed(false)
    try {
      const api = new ReaderApi()
      const result = await api.extractText(snapshot.root, snapshot.selected, 1, Math.max(totalPages, 1))
      if (!result.ok) {
        setFailed(true)
        return
      }
      const blocks = splitPageBlocks(result.value.text)
      const found: SearchHit[] = []
      for (const block of blocks) {
        for (const hit of matchAll(block.text, keyword)) {
          found.push({ ...hit, page: block.page })
        }
      }
      setHits(found)
      setActiveIndex(found.length > 0 ? 0 : -1)
    } catch {
      setFailed(true)
    } finally {
      setSearching(false)
    }
  }, [query, store, totalPages])

  // Focus one hit: jump to its page and highlight the (page-local) occurrence.
  // The panel stays open so previous / next keep working.
  const focusHit = useCallback((rawIndex: number): void => {
    const list = hits
    if (list === null || list.length === 0) return
    const index = ((rawIndex % list.length) + list.length) % list.length
    const hit = list[index]
    if (hit === undefined) return
    setActiveIndex(index)
    const occurrence = list.slice(0, index).filter((other) => other.page === hit.page).length
    store.focusSearch(hit.page, query.trim(), occurrence)
  }, [hits, query, store])

  const choose = useCallback((index: number): void => {
    focusHit(index)
  }, [focusHit])

  const focusPrevious = useCallback((): void => {
    focusHit((activeIndex >= 0 ? activeIndex : 0) - 1)
  }, [focusHit, activeIndex])

  const focusNext = useCallback((): void => {
    focusHit((activeIndex >= 0 ? activeIndex : -1) + 1)
  }, [focusHit, activeIndex])

  const hasHits = hits !== null && hits.length > 0

  return (
    <div className={css.searchPanel} onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className={css.searchBox}>
        <div className={css.searchHeader}>
          <input
            className={css.searchInput}
            value={query}
            autoFocus
            placeholder={t('search.placeholder')}
            onChange={(event) => { setQuery(event.target.value); setHits(null); setActiveIndex(0) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void run()
              else if (event.key === 'Escape') onClose()
            }}
          />
          <button type="button" className={css.searchRunBtn} disabled={searching || query.trim() === ''} onClick={() => void run()}>
            {searching ? t('ai.running') : t('search.run')}
          </button>
          <button type="button" className={css.treeMenuBtnDummy} onClick={onClose}>{t('ai.close')}</button>
        </div>
        <div className={css.searchCountRow}>
          {failed
            ? <span className={css.searchResultCount}>{t('search.failed')}</span>
            : hits !== null && (
              <>
                <span className={css.searchResultCount}>
                  {hits.length === 0 ? t('search.empty') : fill(t('search.count'), { n: hits.length })}
                </span>
                {hasHits && (
                  <span className={css.searchNav}>
                    <span className={css.searchPosition}>{fill(t('search.position'), { index: activeIndex + 1, total: hits!.length })}</span>
                    <button type="button" className={css.searchNavBtn} onClick={focusPrevious} title={t('search.prev')}>{'←'}</button>
                    <button type="button" className={css.searchNavBtn} onClick={focusNext} title={t('search.next')}>{'→'}</button>
                  </span>
                )}
              </>
            )}
        </div>
        {hasHits && (
          <div className={css.searchResults}>
            {hits!.map((hit, index) => (
              <button
                key={`${hit.page}-${index}`}
                type="button"
                className={`${css.searchResultItem} ${index === activeIndex ? css.searchResultItemActive : ''}`}
                onClick={() => choose(index)}
              >
                <div className={css.searchResultPage}>{t('stage.page')}… P{hit.page}</div>
                <div className={css.searchResultText}>
                  {hit.before}
                  <mark>{hit.hit}</mark>
                  {hit.after}
                </div>
              </button>
            ))}
          </div>
        )}
        {hits === null && !failed && (
          <div className={css.notesEmpty} style={{ padding: '12px 14px' }}>
            {t('stage.page')}… {totalPages} · {t('search.title')}
          </div>
        )}
      </div>
    </div>
  )
}
