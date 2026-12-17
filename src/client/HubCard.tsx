/**
 * Reader card inside the Tools panel: the same open action as the sidebar
 * entry, presented in the plugin hub's grid so the reader can also be reached
 * from the collected tool list.
 * @module dsh-reader/client/HubCard
 */

import { useSyncExternalStore } from 'react'
import { READER_ICON } from './icons.ts'
import { t } from './locales.ts'
import type { OpenController } from './store.ts'
import css from './styles/reader.module.css'

/**
 * Render the reader's Tools-panel card.
 * @param props - the open controller.
 * @returns the card button.
 */
export function ReaderHubCard({ controller }: { controller: OpenController }): React.JSX.Element {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  return (
    <button
      type="button"
      className={css.hubCard}
      data-active={state.open ? 'true' : undefined}
      title={t('entry.tooltip')}
      onClick={() => controller.toggle()}
    >
      <span className={css.hubCardIcon} dangerouslySetInnerHTML={{ __html: READER_ICON }} />
      <span className={css.hubCardTitle}>{t('entry.label')}</span>
      <span className={css.hubCardDesc}>{t('entry.tooltip')}</span>
    </button>
  )
}
