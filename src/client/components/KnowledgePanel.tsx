/**
 * Knowledge-base panel: shows every article's aggregated notes (summary /
 * annotations / review) grouped by article, offers "只在已读论文里提问" — an
 * ask mode restricted to the notes of papers the user has actually read
 * (status reading/done) — and one-click generation of a local knowledge base
 * markdown into `library/知识库/README.md` (feature C).
 * @module dsh-reader/client/components/KnowledgePanel
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import type { KbArticle, KbCollection } from '../../core/knowledge.ts'
import { isReadStatus } from '../../core/knowledge.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'
import { coupledModelSelect, groupModelsByProvider, MODEL_KEY_SEP, preferredModelKey, modelKeyOf, modelLabel, providerLabel, splitModelKey } from '../model-select.ts'
import { MarkdownRenderer } from './MarkdownRenderer.tsx'
import type { ModelOption } from '../../core/types.ts'

export interface KnowledgePanelProps {
  store: LibraryStore
  onClose: () => void
}

/** Knowledge accretion panel (C). */
export function KnowledgePanel({ store, onClose }: KnowledgePanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const apiRef = useRef<ReaderApi | null>(null)
  apiRef.current ??= new ReaderApi()
  const abortRef = useRef<AbortController | null>(null)

  const [collection, setCollection] = useState<KbCollection | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [models, setModels] = useState<ModelOption[]>([])
  const [modelKey, setModelKey] = useState('')
  // The coupled provider→model selects derive from the same key the run path persists.
  const modelCoupling = coupledModelSelect(models, modelKey)
  const modelCouplingGroups = groupModelsByProvider(models)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [asking, setAsking] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [generatedFile, setGeneratedFile] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const dialogSizing = useDialogSizing('dsh-reader:knowledge-dialog-size')

  useEffect(() => {
    let cancelled = false
    if (state.root === '') return undefined
    void apiRef.current!.kbCollect(state.root).then((result) => {
      if (cancelled) return
      if (result.ok) setCollection(result.value)
      else setError(result.error.message)
    })
    void apiRef.current!.listModels().then((list) => {
      if (!cancelled) {
        setModels(list)
        setModelKey(preferredModelKey(list))
      }
    })
    return () => { cancelled = true }
  }, [state.root])

  // Abort an in-flight KB ask when the panel closes.
  useEffect(() => () => { abortRef.current?.abort() }, [])

  const ask = useCallback(async (): Promise<void> => {
    const q = question.trim()
    if (q === '' || state.root === '' || modelKey === '' || asking) return
    const split = splitModelKey(modelKey)
    if (split === null) return
    const controller = new AbortController()
    abortRef.current = controller
    setAsking(true)
    setError(null)
    setAnswer('')
    try {
      for await (const event of apiRef.current!.kbAsk({ cwd: state.root, provider: split.provider, model: split.model, question: q }, controller.signal)) {
        if (event == null) continue
        if (event.kind === 'delta') setAnswer((prev) => prev + event.text)
        else if (event.kind === 'error') setError(event.message)
      }
    } catch (caught) {
      if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      abortRef.current = null
      setAsking(false)
    }
  }, [question, state.root, modelKey, asking])

  const generate = useCallback(async (): Promise<void> => {
    if (generating || state.root === '') return
    // Generating is a full overwrite of 知识库/README.md: when one already
    // exists, ask before silently replacing its contents.
    const target = '知识库/README.md'
    const exists = await apiRef.current!.fileExists(state.root, target)
    if (exists && !window.confirm(t('kb.overwriteConfirm'))) return
    setGenerating(true)
    setError(null)
    setGeneratedFile(null)
    try {
      const result = await apiRef.current!.kbGenerate(state.root)
      if (result.ok) {
        setGeneratedFile(result.value.file)
        store.reloadDir('知识库')
      } else {
        setError(result.error.message)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setGenerating(false)
    }
  }, [generating, state.root, store])

  const copyAnswer = useCallback((): void => {
    if (answer === '') return
    void navigator.clipboard?.writeText(answer).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [answer])

  const articles = collection?.articles ?? []
  const stats = {
    articles: articles.length,
    notes: articles.reduce((sum, article) => sum + article.notes.length, 0),
    read: articles.filter((article) => isReadStatus(article.status)).length,
  }

  const [openRels, setOpenRels] = useState<Record<string, boolean>>({})

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.knowledgeDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('kb.title')}</span>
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
        {error !== null && <div className={css.aiError}>{error}</div>}
        {collection === null && error === null && <div className={css.notesEmpty}>{t('tree.loading')}</div>}
        {collection !== null && (
          <>
            <div className={css.aiBar}>
              <span className={css.kbStats}>
                {fill(t('kb.stats'), { articles: stats.articles, notes: stats.notes, read: stats.read })}
              </span>
              <span className={css.stageSpacer} />
              <button type="button" className={css.pageBtn} disabled={generating || stats.articles === 0} onClick={() => void generate()}>
                {generating ? t('note.saving') : t('kb.generate')}
              </button>
            </div>
            {generatedFile !== null && <div className={css.kbGenerated}>{t('kb.generatedTo')} {generatedFile}</div>}

            <div className={css.aiBar}>
              <span className={css.aiScopeLabel}>{t('kb.askLabel')}</span>
              <input
                className={css.aiQuestion}
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder={t('kb.askPlaceholder')}
                spellCheck={false}
              />
              {/* 两级联动：先 provider，模型列表取决于它。 */}
              <select
                className={css.aiSelect}
                value={modelCoupling.provider}
                disabled={models.length === 0}
                onChange={(event) => setModelKey(coupledModelSelect(models, `${event.target.value}${MODEL_KEY_SEP}`).effectiveKey)}
              >
                {modelCouplingGroups.map(([provider, groupModels]) => (
                  <option key={provider} value={provider}>{providerLabel(provider, groupModels)}</option>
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
                  <option key={modelKeyOf(model)} value={modelKeyOf(model)}>{modelLabel(model)}</option>
                ))}
                {models.length === 0 && <option value="">—</option>}
              </select>
              <button type="button" className={css.aiRunBtn} disabled={asking || question.trim() === '' || modelKey === '' || stats.read === 0} onClick={() => void ask()}>
                {asking ? t('ai.running') : t('kb.askRun')}
              </button>
            </div>
            {stats.read === 0 && <div className={css.aiMdHint}>{t('kb.askNoRead')}</div>}

            {answer !== '' && (
              <div className={css.kbAnswer}>
                <div className={css.ocrResultHead}>
                  <span>{t('kb.answer')}</span>
                  <button type="button" className={css.aiCopyBtn} onClick={copyAnswer}>
                    {copied ? t('ai.copied') : t('ai.copy')}
                  </button>
                </div>
                <MarkdownRenderer markdown={answer} />
              </div>
            )}

            <div className={css.kbArticles}>
              {stats.articles === 0 && <div className={css.notesEmpty}>{t('kb.empty')}</div>}
              {articles.map((article) => (
                <KbArticleRow
                  key={article.rel}
                  article={article}
                  open={openRels[article.rel] === true}
                  onToggle={() => setOpenRels((prev) => ({ ...prev, [article.rel]: !(prev[article.rel] === true) }))}
                  onOpenArticle={() => store.openPdf(article.rel)}
                />
              ))}
            </div>
          </>
        )}
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}

/** One article group: title + status, expand to read the notes inline. */
function KbArticleRow({ article, open, onToggle, onOpenArticle }: {
  article: KbArticle
  open: boolean
  onToggle: () => void
  onOpenArticle: () => void
}): JSX.Element {
  const statusLabel = article.status === 'reading' ? t('tree.statusReading') : article.status === 'done' ? t('tree.statusDone') : t('stats.todo')
  const read = isReadStatus(article.status)
  return (
    <div className={css.kbArticle}>
      <div className={css.kbArticleHead}>
        <button type="button" className={css.kbArticleToggle} onClick={onToggle}>
          <span className={css.treeCaret}>{open ? 'v' : '>'}</span>
          <span className={css.kbArticleTitle}>{article.title}</span>
          <span className={read ? css.searchLibBadge : css.recommendSkipped}>{statusLabel}</span>
          <span className={css.kbArticleCount}>{article.notes.length}</span>
        </button>
        <button type="button" className={css.pageBtn} onClick={onOpenArticle} title={t('kb.openArticle')}>
          {t('notes.openArticle')}
        </button>
      </div>
      {open && (
        <div className={css.kbArticleBody}>
          {article.notes.map((note) => (
            <div key={note.name} className={css.kbNote}>
              <div className={css.kbNoteName}>{note.name}</div>
              <div className={css.kbNoteContent}>
                <MarkdownRenderer markdown={note.content} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
