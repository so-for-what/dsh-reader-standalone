/**
 * Glossary panel: browse / search / edit the workspace-wide term→definition
 * table. Terms are normalized so the same concept lives in one entry; aliases
 * support alternative spellings. Export copies the whole glossary as
 * markdown. Backed by the gated /dsh-reader/glossary routes (feature D).
 * @module dsh-reader/client/components/GlossaryPanel
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import { normalizeTerm, toGlossaryMarkdown, type GlossaryEntry } from '../../core/glossary.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'

export interface GlossaryPanelProps {
  store: LibraryStore
  onClose: () => void
}

/** Full glossary browsing/editing panel. */
export function GlossaryPanel({ store, onClose }: GlossaryPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const apiRef = useRef<ReaderApi | null>(null)
  apiRef.current ??= new ReaderApi()
  const [entries, setEntries] = useState<GlossaryEntry[]>([])
  const [filter, setFilter] = useState('')
  const [editing, setEditing] = useState<Record<string, { definition: string; aliases: string }>>({})
  const [newTerm, setNewTerm] = useState('')
  const [newDefinition, setNewDefinition] = useState('')
  const [newAliases, setNewAliases] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const dialogSizing = useDialogSizing('dsh-reader:glossary-dialog-size')

  const refresh = useCallback(async (): Promise<void> => {
    if (state.root === '') return
    const result = await new ReaderApi().glossaryList(state.root)
    if (result.ok) setEntries(result.value)
  }, [state.root])

  useEffect(() => { void refresh() }, [refresh])

  const filtered = filter.trim() === ''
    ? entries
    : entries.filter((entry) => entry.term.includes(filter.trim()) || entry.definition.includes(filter.trim()) || (entry.aliases ?? []).some((alias) => alias.includes(filter.trim())))

  const saveEdit = useCallback(async (term: string): Promise<void> => {
    const draft = editing[term]
    if (draft === undefined || state.root === '') return
    const result = await apiRef.current!.glossaryUpsert(state.root, term, draft.definition, draft.aliases.split(/[,，]/).map((s) => s.trim()).filter((s) => s !== ''))
    if (result.ok) {
      setEditing((prev) => { const next = { ...prev }; delete next[term]; return next })
      await refresh()
    } else {
      setNotice(result.error.message)
    }
  }, [editing, state.root, refresh])

  const remove = useCallback(async (term: string): Promise<void> => {
    if (state.root === '') return
    await apiRef.current!.glossaryRemove(state.root, term)
    await refresh()
  }, [state.root, refresh])

  const add = useCallback(async (): Promise<void> => {
    if (state.root === '' || newTerm.trim() === '' || newDefinition.trim() === '') return
    const result = await apiRef.current!.glossaryUpsert(state.root, newTerm.trim(), newDefinition.trim(), newAliases.split(/[,，]/).map((s) => s.trim()).filter((s) => s !== ''))
    if (result.ok) {
      setNewTerm('')
      setNewDefinition('')
      setNewAliases('')
      setNotice('')
      await refresh()
    } else {
      setNotice(result.error.message)
    }
  }, [state.root, newTerm, newDefinition, newAliases, refresh])

  const exportMd = useCallback((): void => {
    void navigator.clipboard?.writeText(toGlossaryMarkdown(entries)).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [entries])

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.glossaryDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('glossary.title')}</span>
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
          <input className={css.aiQuestion} value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t('glossary.filterPlaceholder')} spellCheck={false} />
          <span className={css.glossaryCount}>{fill(t('glossary.count'), { n: entries.length })}</span>
          <button type="button" className={css.aiCopyBtn} onClick={exportMd}>
            {copied ? t('ai.copied') : t('glossary.export')}
          </button>
        </div>

        <div className={css.glossaryAddRow}>
          <input className={css.aiPageInput} value={newTerm} onChange={(event) => setNewTerm(event.target.value)} placeholder={t('glossary.term')} spellCheck={false} />
          <input className={css.aiQuestion} value={newDefinition} onChange={(event) => setNewDefinition(event.target.value)} placeholder={t('glossary.definition')} spellCheck={false} />
          <button type="button" className={css.selBtn} disabled={newTerm.trim() === '' || newDefinition.trim() === ''} onClick={() => void add()}>
            {t('glossary.add')}
          </button>
        </div>

        {notice !== null && <div className={css.aiError}>{notice}</div>}

        <div className={css.glossaryList}>
          {filtered.length === 0 && <div className={css.notesEmpty}>{t('glossary.empty')}</div>}
          {filtered.map((entry) => {
            const draft = editing[entry.term]
            return (
              <div key={normalizeTerm(entry.term)} className={css.glossaryItem}>
                <div className={css.glossaryItemHead}>
                  <span className={css.glossaryTerm}>{entry.term}</span>
                  <div className={css.glossaryItemActions}>
                    {draft !== undefined ? (
                      <button type="button" className={css.selBtn} onClick={() => void saveEdit(entry.term)}>{t('glossary.saveTerm')}</button>
                    ) : (
                      <button type="button" className={css.pageBtn} onClick={() => setEditing((prev) => ({ ...prev, [entry.term]: { definition: entry.definition, aliases: (entry.aliases ?? []).join('，') } }))}>
                        {t('glossary.edit')}
                      </button>
                    )}
                    <button type="button" className={css.noteDelete} onClick={() => void remove(entry.term)}>{t('note.delete')}</button>
                  </div>
                </div>
                {draft === undefined ? (
                  <div className={css.glossaryDef}>{entry.definition}</div>
                ) : (
                  <div className={css.glossaryEditBox}>
                    <textarea className={css.glossaryTextarea} value={draft.definition} onChange={(event) => setEditing((prev) => ({ ...prev, [entry.term]: { ...draft, definition: event.target.value } }))} spellCheck={false} />
                    <input className={css.glossaryInput} value={draft.aliases} onChange={(event) => setEditing((prev) => ({ ...prev, [entry.term]: { ...draft, aliases: event.target.value } }))} placeholder={t('glossary.aliasesPlaceholder')} spellCheck={false} />
                  </div>
                )}
                {draft === undefined && entry.aliases !== undefined && entry.aliases.length > 0 && (
                  <div className={css.glossaryAliases}>{t('glossary.aliases')}: {entry.aliases.join('，')}</div>
                )}
              </div>
            )
          })}
        </div>
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}
