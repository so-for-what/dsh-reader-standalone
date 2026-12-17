/**
 * Clue lookup: “I already know which paper this is.”
 *
 * The recommend panel's main box answers the fuzzy question (“what should I
 * read about X?”) and spends model quota doing it. This box answers the exact
 * question — a title fragment, an arXiv id, a DOI, an author, or a whole
 * reference line pasted from a PDF — and spends none, because the answer is
 * already indexed upstream.
 *
 * The design commitment that shapes the whole component: **the box shows what
 * it understood, live**. Pasting a bibliography line is the fastest way to use
 * this, and it only works if the user can see that `Chi, Xu, Koltun. Learning
 * to See in the Dark. 2018` became “authors + title + year” rather than one
 * long title string. The parsed chips under the input are that contract, and
 * the expanded form lets the user correct one field without re-typing the rest.
 *
 * Parsing/scoring rules live in `core/lookup.ts` (pure, unit-tested); this file
 * is only the view plus the one request.
 * @module dsh-reader/client/components/LookupBox
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ReaderApi } from '../api.ts'
import type { RecommenderCandidate } from '../../core/types.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { parseLookupClues, hasAnyClue, type LookupClues } from '../../core/lookup.ts'

/**
 * Where the last lookup is parked.
 *
 * A lookup is a *finding*, not a scratch pad: closing the panel and reopening it
 * to re-read the abstract you just located is normal, and the search sessions'
 * storage does not apply here (they are semantic-search drafts). Kept per
 * browser, like the session store, because it is UI state rather than library
 * data — the library itself lives on the host.
 */
const LOOKUP_STORE_KEY = 'dsh.reader.lookupResult'

/** The slice worth remembering: the input, the parsed clues and the hits. */
interface StoredLookup {
  raw: string
  candidates: RecommenderCandidate[]
  usedSources: string[]
  failedSources: string[]
  clues: LookupClues
  fetched: number
  emptyReason?: 'cjk-only'
}

/** Read the parked lookup (null when absent or unusable — never throws). */
function loadStoredLookup(): StoredLookup | null {
  let raw: string | null = null
  try { raw = window.localStorage.getItem(LOOKUP_STORE_KEY) } catch { return null }
  if (raw === null || raw === '') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as Record<string, unknown>
    const candidates = Array.isArray(record.candidates)
      ? record.candidates.filter((item): item is RecommenderCandidate =>
          typeof item === 'object' && item !== null && typeof (item as RecommenderCandidate).id === 'string')
      : []
    const clues = (typeof record.clues === 'object' && record.clues !== null ? record.clues : {}) as LookupClues
    return {
      raw: typeof record.raw === 'string' ? record.raw : '',
      candidates,
      usedSources: Array.isArray(record.usedSources) ? record.usedSources.filter((s): s is string => typeof s === 'string') : [],
      failedSources: Array.isArray(record.failedSources) ? record.failedSources.filter((s): s is string => typeof s === 'string') : [],
      clues: {
        arxivId: typeof clues.arxivId === 'string' ? clues.arxivId : '',
        doi: typeof clues.doi === 'string' ? clues.doi : '',
        title: typeof clues.title === 'string' ? clues.title : '',
        authors: Array.isArray(clues.authors) ? clues.authors.filter((a): a is string => typeof a === 'string') : [],
        year: typeof clues.year === 'string' ? clues.year : '',
      },
      fetched: typeof record.fetched === 'number' ? record.fetched : 0,
      ...(record.emptyReason === 'cjk-only' ? { emptyReason: 'cjk-only' as const } : {}),
    }
  } catch {
    return null
  }
}

/** Best-effort write (a quota / private-mode failure must never break the view). */
function saveStoredLookup(value: StoredLookup | null): void {
  try {
    if (value === null) window.localStorage.removeItem(LOOKUP_STORE_KEY)
    else window.localStorage.setItem(LOOKUP_STORE_KEY, JSON.stringify(value))
  } catch { /* quota / private mode */ }
}

/** Source id → the label shown on a result card's badge. */
const SOURCE_LABEL: Record<string, string> = {
  arxiv: 'arXiv',
  'semantic-scholar': 'S2',
  openalex: 'OpenAlex',
}

export interface LookupBoxProps {
  /** Workspace root; the lookup is refused without it (host gate). */
  root: string
  /** Open one located paper (already-downloaded local copy or a download). */
  onDownload: (pick: RecommenderCandidate) => void
  /** Hand a located paper to “find similar” — the natural next step. */
  onFindSimilar: (candidate: RecommenderCandidate) => void
  /** Open a library-relative path (the “already in the library” case). */
  onOpenLocal: (rel: string) => void
  /** Whether a download for this candidate id is currently in flight. */
  isDownloading: (candidateId: string) => boolean
  /** Stop the download batch that contains this candidate. */
  onStopDownload: (candidateId: string) => void
  /** Recorded download outcome for one candidate (path or refusal reason). */
  statusOf: (candidateId: string) => { downloadedPath: string | null; skippedReason: string | null } | undefined
}

/** One parsed clue rendered as a chip ('' when there is nothing to show). */
function clueChips(clues: LookupClues): string[] {
  const chips: string[] = []
  if (clues.arxivId !== '') chips.push(fill(t('recommend.lookupClueId'), { id: clues.arxivId }))
  if (clues.doi !== '') chips.push(fill(t('recommend.lookupClueDoi'), { doi: clues.doi }))
  if (clues.title !== '') {
    const short = clues.title.length > 60 ? `${clues.title.slice(0, 60)}…` : clues.title
    chips.push(fill(t('recommend.lookupClueTitle'), { title: short }))
  }
  if (clues.authors.length > 0) chips.push(fill(t('recommend.lookupClueAuthors'), { authors: clues.authors.join(', ') }))
  if (clues.year !== '') chips.push(fill(t('recommend.lookupClueYear'), { year: clues.year }))
  return chips
}

/**
 * The clue lookup block: one smart box, an expandable field form, and the
 * result list. Results reuse the panel's candidate card styling but NOT its
 * download/selection machinery — a lookup returns “this is the paper”, usually
 * one row, so per-row actions (download / find similar / open) are what matter.
 */
export function LookupBox(props: LookupBoxProps): JSX.Element {
  const { root, onDownload, onFindSimilar, onOpenLocal } = props
  // Restored once, on mount: reopening the panel must show the paper you just
  // located instead of an empty box.
  const restored = useRef<StoredLookup | null>(null)
  if (restored.current === null) restored.current = loadStoredLookup()
  const [raw, setRaw] = useState(restored.current?.raw ?? '')
  /** Field overrides from the expanded form; '' means “use the parsed value”. */
  const [form, setForm] = useState<{ title: string; authors: string; year: string; arxivId: string; doi: string }>({
    title: '', authors: '', year: '', arxivId: '', doi: '',
  })
  const [formOpen, setFormOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<StoredLookup | null>(restored.current)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  // The parsed preview must come from the SAME function the host calls, or the
  // user would be told one thing and searched another.
  const parsed = useMemo(() => parseLookupClues(raw), [raw])
  // A field the user typed wins; otherwise show what parsing found.
  const effective: LookupClues = useMemo(() => ({
    arxivId: form.arxivId.trim() !== '' ? form.arxivId.trim() : parsed.arxivId,
    doi: form.doi.trim() !== '' ? form.doi.trim() : parsed.doi,
    title: form.title.trim() !== '' ? form.title.trim() : parsed.title,
    authors: form.authors.trim() !== ''
      ? form.authors.split(/[,，;；]/).map((name) => name.trim()).filter((name) => name !== '')
      : parsed.authors,
    year: form.year.trim() !== '' ? form.year.trim() : parsed.year,
  }), [form, parsed])
  const ready = hasAnyClue(effective)
  const chips = clueChips(effective)

  const run = useCallback(async (): Promise<void> => {
    if (busy || !ready || root === '') return
    setBusy(true)
    setError(null)
    // Send BOTH the raw paste and the resolved fields: the host re-parses the
    // raw text for anything the form did not override, so a later parser
    // improvement applies without the user re-typing.
    const api = new ReaderApi()
    const response = await api.lookupPaper(root, {
      raw,
      ...(effective.title !== '' ? { title: effective.title } : {}),
      ...(effective.authors.length > 0 ? { authors: effective.authors } : {}),
      ...(effective.year !== '' ? { year: effective.year } : {}),
      ...(effective.arxivId !== '' ? { arxivId: effective.arxivId } : {}),
      ...(effective.doi !== '' ? { doi: effective.doi } : {}),
    })
    setBusy(false)
    if (!response.ok) {
      setError(response.error.message)
      setResult(null)
      saveStoredLookup(null)
      return
    }
    const stored: StoredLookup = { raw, ...response.value }
    setResult(stored)
    // Park the finding so closing the panel does not lose it (see LOOKUP_STORE_KEY).
    saveStoredLookup(stored)
    // One hit needs no click to reveal: a lookup's whole point is “this is it”.
    if (response.value.candidates.length === 1) {
      setExpanded({ [response.value.candidates[0]!.id]: true })
    }
  }, [busy, ready, root, raw, effective])

  /**
   * Re-check the “already in the library” markers against the disk.
   *
   * `inLibrary` is decided when the paper is *located* and then persisted with
   * the result, so deleting the file (or letting it go to the trash) left the
   * card still claiming a local copy — which hides the download button entirely,
   * because that branch wins over `pdfUrl`. Verified per mount and per new
   * result; a path that has gone missing simply stops counting as on-disk.
   */
  const [vanished, setVanished] = useState<Record<string, boolean>>({})
  useEffect(() => {
    const candidates = result?.candidates ?? []
    const marked = candidates.filter((cand) => cand.inLibrary !== undefined && cand.inLibrary !== '')
    if (root === '' || marked.length === 0) return
    let cancelled = false
    const api = new ReaderApi()
    void (async () => {
      const gone: Record<string, boolean> = {}
      for (const cand of marked) {
        const exists = await api.fileExists(root, cand.inLibrary as string)
        if (!exists) gone[cand.id] = true
      }
      if (!cancelled && Object.keys(gone).length > 0) setVanished(gone)
    })()
    return () => { cancelled = true }
  }, [root, result])

  /** A marker only counts when the file is still on disk (see the effect above). */
  const inLibraryOf = (candidate: RecommenderCandidate): string => {
    if (vanished[candidate.id] === true) return ''
    return candidate.inLibrary ?? ''
  }

  return (
    <div className={css.lookupBox}>
      <div className={css.aiBar}>
        <span className={css.aiScopeLabel}>{t('recommend.lookup')}</span>
        <span className={css.lookupMeta}>{t('recommend.lookupHint')}</span>
      </div>
      <textarea
        className={css.lookupInput}
        data-lookup-input=""
        value={raw}
        placeholder={t('recommend.lookupPlaceholder')}
        spellCheck={false}
        onChange={(event) => { setRaw(event.target.value); setError(null) }}
      />
      {chips.length > 0 && (
        <div className={css.lookupParsed}>
          {t('recommend.lookupRecognized')}
          <span className={css.lookupParsedChip}>{chips.join(' · ')}</span>
        </div>
      )}
      <div className={css.aiBar}>
        <button type="button" className={css.aiRunBtn} disabled={busy || !ready || root === ''} onClick={() => void run()}>
          {busy ? t('recommend.lookupRunning') : t('recommend.lookupRun')}
        </button>
        <button type="button" className={css.pageBtn} onClick={() => setFormOpen((open) => !open)}>
          {formOpen ? t('recommend.lookupToggleHide') : t('recommend.lookupToggle')}
        </button>
      </div>
      {formOpen && (
        <div className={css.lookupFieldRow}>
          <label className={css.lookupField}>
            <span className={css.lookupFieldLabel}>{t('recommend.lookupTitle')}</span>
            <input
              className={css.lookupFieldInput}
              value={form.title}
              placeholder={parsed.title !== '' ? parsed.title : t('recommend.lookupTitleHint')}
              onChange={(event) => setForm((prev) => ({ ...prev, title: event.target.value }))}
            />
          </label>
          <label className={css.lookupField}>
            <span className={css.lookupFieldLabel}>{t('recommend.lookupAuthors')}</span>
            <input
              className={css.lookupFieldInput}
              value={form.authors}
              placeholder={parsed.authors.length > 0 ? parsed.authors.join(', ') : t('recommend.lookupAuthorsHint')}
              onChange={(event) => setForm((prev) => ({ ...prev, authors: event.target.value }))}
            />
          </label>
          <label className={css.lookupField}>
            <span className={css.lookupFieldLabel}>{t('recommend.lookupYear')}</span>
            <input
              className={css.lookupFieldInput}
              value={form.year}
              placeholder={parsed.year !== '' ? parsed.year : t('recommend.lookupYearHint')}
              onChange={(event) => setForm((prev) => ({ ...prev, year: event.target.value }))}
            />
          </label>
          <label className={css.lookupField}>
            <span className={css.lookupFieldLabel}>{t('recommend.lookupArxivId')}</span>
            <input
              className={css.lookupFieldInput}
              value={form.arxivId}
              placeholder={parsed.arxivId !== '' ? parsed.arxivId : t('recommend.lookupArxivIdHint')}
              onChange={(event) => setForm((prev) => ({ ...prev, arxivId: event.target.value }))}
            />
          </label>
          <label className={css.lookupField}>
            <span className={css.lookupFieldLabel}>{t('recommend.lookupDoi')}</span>
            <input
              className={css.lookupFieldInput}
              value={form.doi}
              placeholder={parsed.doi !== '' ? parsed.doi : t('recommend.lookupDoiHint')}
              onChange={(event) => setForm((prev) => ({ ...prev, doi: event.target.value }))}
            />
          </label>
        </div>
      )}
      {error !== null && <div className={css.lookupWarn}>{error}</div>}
      {result !== null && (
        <>
          <div className={css.lookupMeta}>
            {result.usedSources.length > 0 && `${fill(t('recommend.lookupSources'), { sources: result.usedSources.join(' / ') })}`}
            {result.usedSources.length > 0 && ' · '}
            {fill(t('recommend.lookupFetched'), { n: result.fetched })}
          </div>
          {result.failedSources.length > 0 && (
            <div className={css.lookupWarn}>
              {fill(t('recommend.lookupFailed'), { sources: result.failedSources.join('；') })}
            </div>
          )}
          {result.candidates.length === 0 && (
            <div className={css.recommendEmpty}>
              {/* A CJK-only clue against English-only indexes is a *reason*, not
                  just an absence: saying so is the difference between “this
                  paper does not exist” and “translate the title first”. */}
              {result.emptyReason === 'cjk-only' ? t('recommend.lookupCjkOnly') : t('recommend.lookupEmpty')}
            </div>
          )}
          {result.candidates.map((candidate) => {
            const status = props.statusOf(candidate.id)
            const downloading = props.isDownloading(candidate.id)
            const open = expanded[candidate.id] === true
            const hasAbstract = (candidate.abstract ?? '').trim() !== ''
            return (
              <div key={`lookup-${candidate.id}`} className={css.recommendItem}>
                <div className={css.recommendItemHead}>
                  <span className={css.searchLibBadge}>{SOURCE_LABEL[candidate.source] ?? candidate.source}</span>
                  {inLibraryOf(candidate) !== '' && (
                    <span className={css.recommendInLibraryBadge} title={inLibraryOf(candidate)}>
                      {t('recommend.inLibrary')}
                    </span>
                  )}
                  <span className={css.recommendItemTitle}>{candidate.title}</span>
                  {candidate.verdict !== undefined && (
                    <span className={`${css.recommendVerdict} ${candidate.verdict === 'high' ? css.recommendVerdictHigh : candidate.verdict === 'medium' ? css.recommendVerdictMedium : css.recommendVerdictLow}`}>
                      {t(`recommend.verdict.${candidate.verdict}`)}
                    </span>
                  )}
                  <span className={css.recommendItemScore}>{candidate.score}</span>
                </div>
                <div className={css.recommendItemMeta}>
                  {candidate.published}
                  {candidate.authors !== '' ? ` · ${candidate.authors.slice(0, 90)}` : ''}
                  {candidate.venue !== undefined && candidate.venue !== '' ? ` · ${candidate.venue}` : ''}
                  {candidate.citationCount !== undefined
                    ? ` · ${fill(t('recommend.citations'), { n: candidate.citationCount })}`
                    : ''}
                </div>
                {/* The evidence for the match, in the record's own words. */}
                {candidate.reason !== '' && <div className={css.lookupEvidence}>{candidate.reason}</div>}
                {open && hasAbstract && <div className={css.recommendAbstract}>{candidate.abstract}</div>}
                <div className={css.aiBar}>
                  {downloading ? (
                    <>
                      <span className={css.recommendProgress}>{t('recommend.downloading')}</span>
                      <button type="button" className={css.pageBtn} onClick={() => props.onStopDownload(candidate.id)}>
                        {t('recommend.downloadStop')}
                      </button>
                    </>
                  ) : status !== undefined && status.downloadedPath !== null ? (
                    <button type="button" className={css.pageBtn} onClick={() => props.onOpenLocal(status.downloadedPath as string)}>
                      {t('recommend.saved')}: {status.downloadedPath}
                    </button>
                  ) : status !== undefined && status.skippedReason !== null ? (
                    // A failed attempt must keep a way to try again. This branch
                    // used to render the reason *instead of* any button, so one
                    // timeout left the card permanently without a download
                    // affordance — the only way out was to clear the session.
                    <span className={css.recommendSkipped}>
                      {status.skippedReason}
                      {candidate.pdfUrl !== '' && (
                        <button
                          type="button"
                          className={css.pageBtn}
                          onClick={() => onDownload(candidate)}
                        >
                          {t('recommend.downloadRetry')}
                        </button>
                      )}
                    </span>
                  ) : inLibraryOf(candidate) !== '' ? (
                    <button type="button" className={css.pageBtn} onClick={() => props.onOpenLocal(inLibraryOf(candidate))}>
                      {t('recommend.inLibraryOpen')}
                    </button>
                  ) : candidate.pdfUrl !== '' ? (
                    <button type="button" className={css.pageBtn} onClick={() => onDownload(candidate)}>
                      {t('recommend.downloadOne')}
                    </button>
                  ) : (
                    // OpenAlex resolves the identity, not the file: say so
                    // instead of offering a download the host would refuse.
                    <span className={css.recommendSkipped}>{t('recommend.lookupNoDownload')}</span>
                  )}
                  <button type="button" className={css.pageBtn} onClick={() => onFindSimilar(candidate)}>
                    {t('recommend.findNeighbours')}
                  </button>
                  {hasAbstract && (
                    <button
                      type="button"
                      className={css.pageBtn}
                      onClick={() => setExpanded((prev) => ({ ...prev, [candidate.id]: !open }))}
                    >
                      {open ? t('recommend.abstractHide') : t('recommend.abstractShow')}
                    </button>
                  )}
                  {candidate.url !== '' && (
                    <a className={css.recommendOpen} href={candidate.url} target="_blank" rel="noreferrer">
                      {t('recommend.openOnline')}
                    </a>
                  )}
                </div>
              </div>
            )
          })}
        </>
      )}
    </div>
  )
}
