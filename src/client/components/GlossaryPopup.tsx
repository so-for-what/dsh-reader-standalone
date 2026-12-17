/**
 * Glossary popup: opened from the in-page selection toolbar ("术语"). It looks
 * the selected text up in the workspace-wide glossary, shows any matching
 * entries, and lets you add the selection as a new term (definition typed or
 * AI-generated via the new 'define' ask mode). Cross-article: one table per
 * workspace, so the same concept is defined once and reused everywhere.
 * @module dsh-reader/client/components/GlossaryPopup
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { ReaderApi } from '../api.ts'
import { matchGlossary, normalizeTerm, type GlossaryEntry } from '../../core/glossary.ts'
import { t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { preferredModelKey, splitModelKey } from '../model-select.ts'
import type { ModelOption } from '../../core/types.ts'

export interface GlossaryPopupProps {
  root: string
  /** The selected text used as the lookup / new-term seed. */
  selection: string
  onClose: () => void
}

/** Small glossary popup anchored over the selection. */
export function GlossaryPopup({ root, selection, onClose }: GlossaryPopupProps): JSX.Element {
  const apiRef = useRef<ReaderApi | null>(null)
  apiRef.current ??= new ReaderApi()
  const [entries, setEntries] = useState<GlossaryEntry[]>([])
  const [models, setModels] = useState<ModelOption[]>([])
  const [modelKey, setModelKey] = useState('')
  const [term, setTerm] = useState(selection.trim())
  const [definition, setDefinition] = useState('')
  const [aliases, setAliases] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [defining, setDefining] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    if (root === '') return
    const result = await apiRef.current!.glossaryList(root)
    if (result.ok) setEntries(result.value)
  }, [root])

  useEffect(() => {
    void refresh()
    void apiRef.current!.listModels().then((list) => {
      setModels(list)
      setModelKey(preferredModelKey(list))
    })
  }, [refresh])

  useEffect(() => () => { abortRef.current?.abort() }, [])

  const matched = matchGlossary(entries, term)
  const exact = normalizeTerm(selection.trim()) !== '' && matched.some((entry) => normalizeTerm(entry.term) === normalizeTerm(selection.trim()))

  const aiDefine = useCallback(async (): Promise<void> => {
    if (root === '' || modelKey === '' || term.trim() === '' || defining) return
    const split = splitModelKey(modelKey)
    if (split === null) return
    const controller = new AbortController()
    abortRef.current = controller
    setDefining(true)
    setDefinition('')
    try {
      for await (const event of apiRef.current!.ask({ provider: split.provider, model: split.model, mode: 'define', text: term.trim() }, controller.signal)) {
        if (event == null) continue
        if (event.kind === 'delta') setDefinition((prev) => prev + event.text)
        else if (event.kind === 'error') setNotice(event.message)
      }
    } catch (caught) {
      if (!controller.signal.aborted) setNotice(caught instanceof Error ? caught.message : String(caught))
    } finally {
      abortRef.current = null
      setDefining(false)
    }
  }, [root, modelKey, term, defining])

  const save = useCallback(async (): Promise<void> => {
    if (root === '' || term.trim() === '' || definition.trim() === '') return
    const aliasesList = aliases.split(/[,，]/).map((s) => s.trim()).filter((s) => s !== '')
    const result = await apiRef.current!.glossaryUpsert(root, term.trim(), definition.trim(), aliasesList)
    if (result.ok) {
      setNotice(t('glossary.saved'))
      await refresh()
    } else {
      setNotice(result.error.message)
    }
  }, [root, term, definition, aliases, refresh])

  const remove = useCallback(async (entryTerm: string): Promise<void> => {
    if (root === '') return
    await apiRef.current!.glossaryRemove(root, entryTerm)
    await refresh()
  }, [root, refresh])

  return (
    <div className={css.glossaryOverlay} data-glossary-overlay="" onClick={onClose}>
      <div className={css.glossaryPop} onClick={(event) => event.stopPropagation()}>
        <div className={css.commentPopHeader}>
          <span>{t('glossary.title')}</span>
          <button type="button" className={css.aiClose} onClick={onClose}>{t('ai.close')}</button>
        </div>

        {matched.length > 0 && (
          <div className={css.glossaryMatches}>
            {matched.map((entry) => (
              <div key={entry.term} className={css.glossaryMatch}>
                <div className={css.glossaryMatchHead}>
                  <span className={css.glossaryTerm}>{entry.term}</span>
                  <button type="button" className={css.noteDelete} onClick={() => void remove(entry.term)}>{t('note.delete')}</button>
                </div>
                <div className={css.glossaryDef}>{entry.definition}</div>
                {entry.aliases !== undefined && entry.aliases.length > 0 && (
                  <div className={css.glossaryAliases}>{t('glossary.aliases')}: {entry.aliases.join('，')}</div>
                )}
              </div>
            ))}
          </div>
        )}

        {(!matched.length || !exact) && (
          <div className={css.glossaryAdd}>
            <div className={css.glossaryField}>
              <span className={css.aiScopeLabel}>{t('glossary.term')}</span>
              <input className={css.glossaryInput} value={term} onChange={(event) => setTerm(event.target.value)} spellCheck={false} />
              <button type="button" className={css.pageBtn} disabled={defining || modelKey === '' || term.trim() === ''} onClick={() => void aiDefine()}>
                {defining ? t('ai.running') : t('glossary.aiDefine')}
              </button>
            </div>
            <div className={css.glossaryField}>
              <span className={css.aiScopeLabel}>{t('glossary.definition')}</span>
              <textarea className={css.glossaryTextarea} value={definition} onChange={(event) => setDefinition(event.target.value)} placeholder={t('glossary.definePlaceholder')} spellCheck={false} />
            </div>
            <div className={css.glossaryField}>
              <span className={css.aiScopeLabel}>{t('glossary.aliases')}</span>
              <input className={css.glossaryInput} value={aliases} onChange={(event) => setAliases(event.target.value)} placeholder={t('glossary.aliasesPlaceholder')} spellCheck={false} />
            </div>
            <div className={css.glossaryActions}>
              <button type="button" className={css.selBtn} disabled={term.trim() === '' || definition.trim() === ''} onClick={() => void save()}>
                {t('glossary.saveTerm')}
              </button>
            </div>
          </div>
        )}
        {notice !== null && <div className={css.glossaryNotice}>{notice}</div>}
      </div>
    </div>
  )
}
