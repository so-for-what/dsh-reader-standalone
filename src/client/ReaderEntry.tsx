/**
 * Reader entry in the sidebar foot, registered into the shell's
 * `sidebar.footer.action` seat — the same seat model-vitals uses, so the shell
 * owns the row chrome and the wide/rail switch instead of a DOM-injected row
 * healing itself through a MutationObserver.
 * @module dsh-reader/client/ReaderEntry
 */

import { useSyncExternalStore } from 'react'
import { READER_ICON } from './icons.ts'
import { t } from './locales.ts'
import type { OpenController } from './store.ts'
import css from './styles/reader.module.css'

/** Owner props of the footer-action seat. */
export interface ReaderEntryProps {
  /** Whether the sidebar renders wide content (false = 56px rail, icon only). */
  wide: boolean
}

/**
 * Render the reader entry row.
 * @param props - the open controller plus the shell's column state.
 * @returns the entry button.
 */
export function ReaderEntry({ controller, wide }: { controller: OpenController } & ReaderEntryProps): React.JSX.Element {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  return (
    <button
      type="button"
      className={css.entry}
      data-active={state.open ? 'true' : undefined}
      title={t('entry.tooltip')}
      aria-label={t('entry.label')}
      onClick={() => controller.toggle()}
    >
      <span className={css.entryIcon} dangerouslySetInnerHTML={{ __html: READER_ICON }} />
      {wide ? <span className={css.entryLabel}>{t('entry.label')}</span> : null}
    </button>
  )
}
