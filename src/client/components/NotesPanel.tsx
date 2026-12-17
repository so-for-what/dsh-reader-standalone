/**
 * Notes panel: only the explicit comment annotations (批注) of the current
 * PDF. Highlights and underlines live on the page itself and are toggled by
 * re-selecting the text, so they never appear in this list.
 * @module dsh-reader/client/components/NotesPanel
 */

import { useState, useSyncExternalStore } from 'react'
import type { LibraryStore } from '../store.ts'
import { t } from '../locales.ts'
import css from '../styles/reader.module.css'

export interface NotesPanelProps {
  store: LibraryStore
}

/** The current PDF's comment list (no highlight/underline rows), collapsible. */
export function NotesPanel({ store }: NotesPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const comments = state.annotations.filter((annotation) => annotation.kind === 'comment')
  const [collapsed, setCollapsed] = useState(false)

  return (
    <div className={css.notes}>
      <button type="button" className={css.notesTitle} onClick={() => setCollapsed((value) => !value)}>
        <span>{t('note.listTitle')}</span>
        <span className={css.notesCount}>{comments.length}</span>
        <span className={css.notesToggle}>{collapsed ? '›' : '⌄'}</span>
      </button>
      {!collapsed && (comments.length === 0
        ? <div className={css.notesEmpty}>{t('note.empty')}</div>
        : comments.map((annotation) => (
          <div
            key={annotation.id}
            className={css.noteItem}
            role="button"
            title={t('note.jumpHint')}
            onClick={() => store.jumpToAnnotation(annotation.id, annotation.page)}
          >
            <div className={css.notePage}>
              {t('mark.comment')}
              <span className={css.notePageNum}>P{annotation.page}</span>
            </div>
            <div className={css.noteComment}>{annotation.comment ?? ''}</div>
            <button
              type="button"
              className={css.noteDelete}
              onClick={(event) => { event.stopPropagation(); void store.removeAnnotation(annotation.id) }}
            >
              {t('note.delete')}
            </button>
          </div>
        )))}
    </div>
  )
}