/**
 * Markdown stage: viewer + in-place source editor for the `.md` files that
 * live next to the PDFs in the library (reviews / notes). The rendered view
 * shares the reader's MarkdownRenderer (GFM tables, fenced code, KaTeX math,
 * images), while editing stays a raw-source textarea that writes back the
 * markdown source. Selection is forwarded to the library store so the AI
 * sidebar can reuse the same selection quoting as the PDF stage.
 * @module dsh-reader/client/components/MarkdownStage
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import type { LibraryStore } from '../store.ts'
import { t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { MarkdownRenderer } from './MarkdownRenderer.tsx'

export interface MarkdownStageProps {
  store: LibraryStore
  /** Open the AI assistant popup (translate / explain / ask). */
  onOpenAi: () => void
}

/** The markdown viewer stage (library .md files). */
export function MarkdownStage({ store, onOpenAi }: MarkdownStageProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const root = state.root
  const path = state.selected
  const bodyRef = useRef<HTMLDivElement>(null)

  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const lastPathRef = useRef<string | null>(null)

  useEffect(() => {
    if (root === '' || path === null) return undefined
    let cancelled = false
    const api = new ReaderApi()
    lastPathRef.current = path
    setText(null)
    setError(null)
    setEditing(false)
    const load = async (): Promise<void> => {
      try {
        const content = await api.fetchText(root, path)
        if (cancelled) return
        setText(content)
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    }
    void load()
    return () => { cancelled = true }
  }, [root, path, store])

  // Forward page-local selections so the AI sidebar can quote them.
  const onMouseUp = (): void => {
    if (editing) return
    const selection = window.getSelection()
    const quote = selection === null ? '' : selection.toString().trim()
    store.setSelection(quote, 0)
    window.getSelection()?.removeAllRanges()
  }

  const startEdit = (): void => {
    setDraft(text ?? '')
    setEditing(true)
  }

  const save = async (): Promise<void> => {
    if (path === null) return
    setSaving(true)
    const ok = await store.saveMarkdown(path, draft)
    setSaving(false)
    if (ok) {
      // Re-read instead of trusting the draft: the host may have rewritten the
      // text on the way in (saving 评价.md syncs its two halves of the one-line
      // verdict), and showing the pre-write draft would make the user think the
      // file says something it does not.
      let stored = draft
      try {
        stored = await new ReaderApi().fetchText(root, path)
      } catch {
        stored = draft
      }
      setText(stored)
      setEditing(false)
    }
  }

  if (error !== null) {
    return <div className={css.stageEmpty}>{t('stage.error')}{'\u2002'}{error}</div>
  }
  if (text === null) {
    return <div className={css.stageEmpty}>{t('stage.loading')}</div>
  }

  return (
    <>
      <div className={css.stageBar}>
        <span className={css.mdTitle}>{state.selectedName}</span>
        <span className={css.stageSpacer} />
        {editing
          ? (
            <>
              <button type="button" className={css.pageBtn} disabled={saving} onClick={() => void save()}>
                {saving ? t('note.saving') : t('note.save')}
              </button>
              <button type="button" className={css.pageBtn} disabled={saving} onClick={() => { setEditing(false); setDraft('') }}>
                {t('note.cancel')}
              </button>
            </>
          )
          : (
            <>
              <button type="button" className={css.pageBtn} onClick={startEdit}>{t('markdown.edit')}</button>
              <button type="button" className={css.pageBtn} onClick={onOpenAi}>{t('ai.title')}</button>
            </>
          )}
      </div>
      {editing
        ? (
          <div className={css.mdEditBody}>
            <textarea
              className={css.mdEditArea}
              value={draft}
              autoFocus
              onChange={(event) => setDraft(event.target.value)}
              spellCheck={false}
            />
          </div>
        )
        : (
          <div className={css.stageBody} ref={bodyRef} onMouseUp={onMouseUp}>
            <div className={css.mdDocument}>
              <MarkdownRenderer markdown={text} />
            </div>
          </div>
        )}
    </>
  )
}
