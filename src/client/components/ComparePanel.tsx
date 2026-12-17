/**
 * Compare panel: read 2..4 PDFs side by side (one column each, same page
 * number synchronized) and fill a 方法/实验/贡献/局限 dimension table — each
 * cell is free text you can type, or one click to have the AI complete it
 * from the paper's full text (reuses the reader's template ask route). The
 * finished table can be copied as markdown or saved into `library/对比/`.
 *
 * Rendering reuses the reader's own PdfPage surface (canvas + text layer) in
 * read-only mode: armed=true, no comments, no selection/annotation wiring, so
 * the columns stay lightweight and safe.
 * @module dsh-reader/client/components/ComparePanel
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist'
import { fileUrl, ReaderApi } from '../api.ts'
import type { ModelOption, ReaderTemplateKey, ReaderTemplateSet } from '../../core/types.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t, type ReaderLocaleKey } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'
import { coupledModelSelect, groupModelsByProvider, MODEL_KEY_SEP, preferredModelKey, modelKeyOf, modelLabel, providerLabel, splitModelKey } from '../model-select.ts'
import { PdfPage } from './PdfPage.tsx'
import {
  compareDimensionsFor,
  assembleComparisonMarkdown,
  clampCompareSet,
  titleFromRel,
  type CompareCells,
} from '../compare-dimensions.ts'

/** Display label key for one research-paper comparison dimension. */
const DIM_LABEL_KEYS: Partial<Record<ReaderTemplateKey, ReaderLocaleKey>> = {
  method: 'ai.tpl.method',
  experiment: 'ai.tpl.experiment',
  contribution: 'ai.tpl.contribution',
  limitation: 'ai.tpl.limitation',
}

/** Display label key for one survey comparison dimension. */
const SURVEY_DIM_LABEL_KEYS: Partial<Record<ReaderTemplateKey, ReaderLocaleKey>> = {
  survey_scope: 'ai.tpl.surveyScope',
  survey_taxonomy: 'ai.tpl.surveyTaxonomy',
  survey_comparison: 'ai.tpl.surveyComparison',
  survey_challenges: 'ai.tpl.surveyChallenges',
}

/** Label key for one dimension of a set (mirrors the template labels). */
function dimLabelKey(set: ReaderTemplateSet, dim: ReaderTemplateKey): ReaderLocaleKey {
  const table = set === 'survey' ? SURVEY_DIM_LABEL_KEYS : DIM_LABEL_KEYS
  const key = table[dim]
  // Every set's dimensions are fully covered by its label table; the fallback
  // keeps a wrong-set or future key from crashing the render.
  return key ?? 'ai.tpl.background'
}

/** A loaded PDF document for one compare column. */
interface LoadedDoc {
  rel: string
  title: string
  doc: PDFDocumentProxy
  numPages: number
}

/** One cell fill state keyed "rel\0dim". */
type FillKey = string

function fillKey(rel: string, dim: ReaderTemplateKey): FillKey {
  return `${rel}\0${dim}`
}

export interface ComparePanelProps {
  store: LibraryStore
  onClose: () => void
}

/** Side-by-side paper comparison + AI-filled dimension table. */
export function ComparePanel({ store, onClose }: ComparePanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const root = state.root
  const papers = clampCompareSet(state.compareSet)

  const apiRef = useRef<ReaderApi | null>(null)
  apiRef.current ??= new ReaderApi()
  const abortRef = useRef<AbortController | null>(null)

  const [docs, setDocs] = useState<Record<string, LoadedDoc>>({})
  const [failedRels, setFailedRels] = useState<string[]>([])
  const [docsError, setDocsError] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const [fitScale, setFitScale] = useState(1)
  const [models, setModels] = useState<ModelOption[]>([])
  const [modelKey, setModelKey] = useState('')
  // The coupled provider→model selects derive from the same key the run path persists.
  const modelCoupling = coupledModelSelect(models, modelKey)
  const modelCouplingGroups = groupModelsByProvider(models)
  const [cells, setCells] = useState<CompareCells>({})
  const [fills, setFills] = useState<Record<FillKey, 'running' | 'done' | 'error'>>({})
  const [compareSet, setCompareSet] = useState<ReaderTemplateSet>('paper')
  const [fillMessage, setFillMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const columnsRef = useRef<HTMLDivElement | null>(null)
  const dialogSizing = useDialogSizing('dsh-reader:compare-dialog-size')

  // Load model options once for the AI-fill selector.
  useEffect(() => {
    let cancelled = false
    void apiRef.current!.listModels().then((list) => {
      if (cancelled) return
      setModels(list)
      setModelKey(preferredModelKey(list))
    })
    return () => { cancelled = true }
  }, [])

  // Load every compare paper as a PDF document; destroy on unmount.
  useEffect(() => {
    let cancelled = false
    const loaded: Record<string, LoadedDoc> = {}
    const tasks = papers.map(async (rel) => {
      const title = titleFromRel(rel)
      try {
        // Ranged load, same as the main stage: with several papers open at
        // once, downloading each whole is the difference between a usable
        // compare view and one that never finishes over a slow link.
        const doc = await getDocument({
          url: fileUrl(root, rel),
          disableAutoFetch: true,
          cMapUrl: '/dsh-reader/assets/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/dsh-reader/assets/standard_fonts/',
        }).promise
        if (cancelled) {
          void doc.destroy()
          return
        }
        loaded[rel] = { rel, title, doc, numPages: doc.numPages }
      } catch (error) {
        if (!cancelled) {
          setFailedRels((prev) => (prev.includes(rel) ? prev : [...prev, rel]))
          setDocsError(error instanceof Error ? error.message : String(error))
        }
      }
    })
    void Promise.all(tasks).then(() => {
      if (cancelled) return
      setDocs(loaded)
      setPage(1)
    })
    return () => {
      cancelled = true
      for (const item of Object.values(loaded)) {
        void item?.doc.destroy().catch(() => {})
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, papers.join('\u0000')])

  // Abort any in-flight AI fill on close.
  useEffect(() => () => { abortRef.current?.abort() }, [])

  // Fit scale: one shared scale so every column shows its current page at the
  // width of the narrowest column.
  const recomputeFit = useCallback(async (): Promise<void> => {
    const columns = columnsRef.current
    if (columns === null || columns.clientWidth <= 0) return
    const perColumn = columns.clientWidth / Math.max(papers.length, 1)
    const avail = Math.max(perColumn - 20, 120)
    let scale = Infinity
    for (const loaded of Object.values(docs)) {
      try {
        const proxy = await loaded.doc.getPage(1)
        const base = proxy.getViewport({ scale: 1 })
        scale = Math.min(scale, avail / base.width)
      } catch {
        // ignore a page-1 measurement failure; keep the current scale
      }
    }
    if (Number.isFinite(scale)) setFitScale(Math.min(Math.max(scale, 0.4), 3))
  }, [docs, papers.length])

  useEffect(() => { void recomputeFit() }, [recomputeFit])

  useEffect(() => {
    const columns = columnsRef.current
    if (columns === null) return undefined
    const observer = new ResizeObserver(() => void recomputeFit())
    observer.observe(columns)
    return () => observer.disconnect()
  }, [recomputeFit])

  const maxPages = Math.min(...Object.values(docs).map((item) => item.numPages), 1)
  const current = Math.min(Math.max(page, 1), maxPages)

  const setCell = (rel: string, dim: ReaderTemplateKey, value: string): void => {
    setCells((prev) => ({ ...prev, [rel]: { ...(prev[rel] ?? {}), [dim]: value } }))
  }

  /** Ensure the full text of one paper is cached (host-side pdf.js extraction). */
  const fullTextOf = async (rel: string): Promise<string | null> => {
    const cacheKey = `${root}\u0000${rel}`
    const cached = fullTextCache.get(cacheKey)
    if (cached !== undefined && cached !== '') return cached
    const loaded = docs[rel]
    if (loaded === undefined) return null
    const result = await apiRef.current!.extractText(root, rel, 1, loaded.numPages)
    if (!result.ok || result.value.text === '') return null
    fullTextCache.set(cacheKey, result.value.text)
    return result.value.text
  }

  const runFill = useCallback(async (rel: string, dim: ReaderTemplateKey): Promise<void> => {
    const key = fillKey(rel, dim)
    const loaded = docs[rel]
    if (root === '' || loaded === undefined || modelKey === '') return
    const split = splitModelKey(modelKey)
    if (split === null) return
    setFills((prev) => ({ ...prev, [key]: 'running' }))
    const controller = abortRef.current ?? new AbortController()
    abortRef.current = controller
    try {
      const text = await fullTextOf(rel)
      if (text === null) throw new Error('no text')
      let accumulated = ''
      for await (const event of apiRef.current!.ask({
        provider: split.provider,
        model: split.model,
        mode: 'template',
        text,
        scope: 'full',
        template: dim,
      }, controller.signal)) {
        if (event == null) continue
        if (event.kind === 'delta') {
          accumulated += event.text
          setCell(rel, dim, accumulated)
        } else if (event.kind === 'error') {
          throw new Error(event.message)
        }
      }
      setFills((prev) => ({ ...prev, [key]: 'done' }))
    } catch (caught) {
      if (!controller.signal.aborted) {
        setFills((prev) => ({ ...prev, [key]: 'error' }))
      }
    }
  }, [root, docs, modelKey])

  /** Fill every empty dimension cell of every paper (small concurrency pool). */
  const fillAll = useCallback(async (): Promise<void> => {
    const dims = compareDimensionsFor(compareSet)
    const work: Array<[string, ReaderTemplateKey]> = []
    for (const paper of papers) {
      for (const dim of dims) {
        const currentValue = cells[paper]?.[dim]?.trim() ?? ''
        if (currentValue === '') work.push([paper, dim])
      }
    }
    if (work.length === 0) return
    setFillMessage(`${t('compare.filling')} ${work.length}`)
    for (const [rel, dim] of work) {
      setFillMessage(`${t('compare.filling')} ${titleFromRel(rel)} · ${t(dimLabelKey(compareSet, dim))}`)
      await runFill(rel, dim)
    }
    setFillMessage('')
  }, [papers, cells, runFill, compareSet])

  const dimensions = compareDimensionsFor(compareSet)

  const copyMarkdown = useCallback((): void => {
    const labels: Partial<Record<ReaderTemplateKey, string>> = {}
    for (const dim of compareDimensionsFor(compareSet)) labels[dim] = t(dimLabelKey(compareSet, dim))
    const md = assembleComparisonMarkdown(
      papers.map((rel) => ({ rel, title: titleFromRel(rel) })),
      cells,
      compareDimensionsFor(compareSet),
      labels,
    )
    void navigator.clipboard?.writeText(md).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [papers, cells, compareSet])

  const saveMarkdown = useCallback(async (): Promise<void> => {
    if (saving || root === '' || papers.length === 0) return
    const labels: Partial<Record<ReaderTemplateKey, string>> = {}
    for (const dim of compareDimensionsFor(compareSet)) labels[dim] = t(dimLabelKey(compareSet, dim))
    const md = assembleComparisonMarkdown(
      papers.map((rel) => ({ rel, title: titleFromRel(rel) })),
      cells,
      compareDimensionsFor(compareSet),
      labels,
    )
    const name = papers.map(titleFromRel).join('+').slice(0, 60).replace(/[\\/:*?"<>|]/g, '-')
    const rel = `对比/${name}.comparison.md`
    // Saving is a full overwrite of the same-named file: when one already
    // exists (an earlier run of the same set), ask before silently replacing.
    const exists = await apiRef.current!.fileExists(root, rel)
    if (exists && !window.confirm(t('compare.overwriteConfirm'))) return
    setSaving(true)
    try {
      const result = await apiRef.current!.writeMarkdown(root, rel, md)
      if (result.ok) store.reloadDir('对比')
      else setDocsError(result.error.message)
    } finally {
      setSaving(false)
    }
  }, [saving, root, papers, cells, store, compareSet])

  const docsLoading = papers.some((rel) => docs[rel] === undefined && !failedRels.includes(rel))
  const hasAi = modelKey !== '' && Object.keys(docs).length > 0

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.compareDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('compare.title')}</span>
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

        {papers.length === 0 ? (
          <div className={css.notesEmpty}>{t('compare.empty')}</div>
        ) : (
          <>
            <div className={css.aiBar}>
              <button type="button" className={css.pageBtn} disabled={current <= 1} onClick={() => setPage(Math.max(1, current - 1))}>
                {t('stage.prev')}
              </button>
              <span>{fill(t('stage.page'), { current, total: maxPages })}</span>
              <button type="button" className={css.pageBtn} disabled={current >= maxPages} onClick={() => setPage(Math.min(maxPages, current + 1))}>
                {t('stage.next')}
              </button>
              <input
                className={css.aiPageInput}
                type="text"
                inputMode="numeric"
                value={String(page)}
                onChange={(event) => { const n = Number.parseInt(event.target.value, 10); if (Number.isFinite(n)) setPage(n) }}
              />
              <span className={css.stageSpacer} />
              {/* 两级联动：先 provider，模型列表取决于它。 */}
              <select
                className={css.aiSelect}
                value={modelCoupling.provider}
                disabled={models.length === 0}
                onChange={(event) => setModelKey(coupledModelSelect(models, `${event.target.value}${MODEL_KEY_SEP}`).effectiveKey)}
              >
                {modelCouplingGroups.map(([provider]) => (
                  <option key={provider} value={provider}>{providerLabel(provider, modelCouplingGroups.find(([p]) => p === provider)?.[1] ?? [])}</option>
                ))}
                {models.length === 0 && <option value="">—</option>}
              </select>
              <select
                className={css.aiSelect}
                value={modelKey}
                onChange={(event) => setModelKey(event.target.value)}
                disabled={models.length === 0}
              >
                {modelCoupling.models.map((model) => (
                  <option key={modelKeyOf(model)} value={modelKeyOf(model)}>
                    {modelLabel(model)}
                  </option>
                ))}
                {models.length === 0 && <option value="">—</option>}
              </select>
            </div>

            {docsError !== null && <div className={css.aiError}>{docsError}</div>}
            {docsLoading ? <div className={css.notesEmpty}>{t('stage.loading')}</div> : (
              <div className={css.columnsWrap}>
                <div className={css.compareColumns} ref={columnsRef}>
                  {papers.map((rel) => {
                    const loaded = docs[rel]
                    return (
                      <div key={rel} className={css.compareCol}>
                        <div className={css.compareColHead}>
                          <span className={css.compareColTitle} title={rel}>{loaded?.title ?? titleFromRel(rel)}</span>
                          {loaded !== undefined && (
                            <button
                              type="button"
                              className={css.pageBtn}
                              onClick={() => { store.openPdf(rel); onClose() }}
                              title={t('compare.openInReader')}
                            >
                              {t('compare.open')}
                            </button>
                          )}
                        </div>
                        <div className={css.compareColBody}>
                          {loaded !== undefined && (
                            <PdfPageForCompare
                              doc={loaded.doc}
                              page={current}
                              scale={fitScale}
                            />
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            <div className={css.aiBar}>
              <span className={css.aiScopeLabel}>{t('compare.dimsTitle')}</span>
              <div className={css.aiModeBar}>
                <button
                  type="button"
                  className={`${css.aiModeBtn} ${compareSet === 'paper' ? css.aiModeBtnActive : ''}`}
                  onClick={() => setCompareSet('paper')}
                >
                  {t('ai.tplSetPaper')}
                </button>
                <button
                  type="button"
                  className={`${css.aiModeBtn} ${compareSet === 'survey' ? css.aiModeBtnActive : ''}`}
                  onClick={() => setCompareSet('survey')}
                >
                  {t('ai.tplSetSurvey')}
                </button>
              </div>
              {fillMessage !== '' && <span className={css.recommendProgress}>{fillMessage}</span>}
            </div>
            <div className={css.compareTable}>
              {dimensions.map((dim) => (
                <div key={dim} className={css.compareDimRow}>
                  <div className={css.compareDimLabel}>{t(dimLabelKey(compareSet, dim))}</div>
                  {papers.map((rel) => {
                    const fill = fills[fillKey(rel, dim)]
                    return (
                      <div key={rel} className={css.compareCell}>
                        <textarea
                          className={css.compareCellInput}
                          value={cells[rel]?.[dim] ?? ''}
                          onChange={(event) => setCell(rel, dim, event.target.value)}
                          placeholder={t('compare.cellPlaceholder')}
                          spellCheck={false}
                        />
                        <button
                          type="button"
                          className={css.pageBtn}
                          disabled={!hasAi || fill === 'running' || !Object.prototype.hasOwnProperty.call(docs, rel)}
                          onClick={() => void runFill(rel, dim)}
                          title={t('compare.fillHint')}
                        >
                          {fill === 'running' ? t('ai.running') : t('compare.fill')}
                        </button>
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>

            <div className={css.aiActions}>
              <button type="button" className={css.pageBtn} onClick={() => void fillAll()} disabled={!hasAi}>
                {t('compare.fillAll')}
              </button>
              <button type="button" className={css.aiCopyBtn} onClick={copyMarkdown}>
                {copied ? t('ai.copied') : t('compare.copyMd')}
              </button>
              <button type="button" className={css.aiCopyBtn} disabled={saving} onClick={() => void saveMarkdown()}>
                {saving ? t('note.saving') : t('compare.saveToLib')}
              </button>
            </div>
          </>
        )}
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}

/** Read-only single-page surface for one compare column (PdfPage wired no-op). */
function PdfPageForCompare({ doc, page, scale }: {
  doc: PDFDocumentProxy
  page: number
  scale: number
}): JSX.Element {
  const noOp = useCallback(() => {}, [])
  return (
    <PdfPage
      page={page}
      doc={doc}
      scale={scale}
      docVersion={0}
      comments={[]}
      pendingMarks={[]}
      armed
      onRegister={noOp as never}
      onUnregister={noOp}
      onOpenComment={noOp}
      onRendered={noOp}
    />
  )
}

/** Per-workspace full-text cache (root\u0000rel → extracted text). */
const fullTextCache = new Map<string, string>()
