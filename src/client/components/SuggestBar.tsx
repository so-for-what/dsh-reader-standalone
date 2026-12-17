/**
 * Suggestion bar: a non-modal strip that proposes research questions for the
 * paper the reader just finished.
 *
 * Design constraints, all deliberate:
 * - **Not a dialog.** A modal would interrupt the reading flow — the very moment
 *   this feature relies on. It sits at the bottom of the reader and ignores the
 *   user if they ignore it.
 * - **One paper at most, no queue.** A stack of prompts is how a helpful feature
 *   becomes a nuisance.
 * - **Every action is explicit.** "Confirm" writes the tag, "None of these" stops
 *   asking about this paper (and three in a row silence the trigger), "Later"
 *   just hides it. Nothing happens without a click.
 * - **It explains itself.** Each row shows the matched terms, so the reader can
 *   see *why* it was proposed and disagree with the reasoning rather than the
 *   result.
 * @module dsh-reader/client/components/SuggestBar
 */

import { useState } from 'react'
import type { PaperSuggestion } from '../../core/research-suggest.ts'
import type { ResearchStance } from '../../core/research-map.ts'
import { t } from '../locales.ts'
import css from '../styles/reader.module.css'

/** How long "later" hides one suggestion before it may resurface (ms). */
export const SUGGEST_SNOOZE_MS = 30 * 60 * 1000

export interface SuggestBarProps {
  suggestion: PaperSuggestion
  /** Called when the reader accepts a question (tag it, then record the verdict). */
  onAccept: (questionId: string, stance: ResearchStance) => void
  /** Called when the reader says none of the proposals fit. */
  onReject: () => void
  /** Called when the reader wants it out of the way for now. */
  onLater: () => void
  /** Whether an accept is in flight (disables the rows). */
  busy?: boolean
}

/** Non-modal research-question suggestion strip. */
export function SuggestBar({ suggestion, onAccept, onReject, onLater, busy = false }: SuggestBarProps): JSX.Element {
  // Default stance stays the cautious one: "borrows" is the model-ish claim the
  // reader can still promote to "supports" later; we never preselect that.
  const [stance, setStance] = useState<ResearchStance>('borrows')
  const name = (suggestion.rel.split('/').pop() ?? suggestion.rel).replace(/\.pdf$/i, '')

  return (
    <div className={css.suggestBar} role="status" aria-live="polite">
      <div className={css.suggestHead}>
        <span className={css.suggestTitle} title={suggestion.rel}>
          {t('suggest.title')} · {name}
        </span>
        <span className={css.suggestActions}>
          <select
            className={css.suggestSelect}
            value={stance}
            disabled={busy}
            onChange={(event) => setStance(event.target.value as ResearchStance)}
            title={t('suggest.stanceHint')}
          >
            <option value="borrows">{t('map.stanceBorrows')}</option>
            <option value="background">{t('map.stanceBackground')}</option>
          </select>
          <button type="button" className={css.noteDelete} onClick={onLater}>{t('suggest.later')}</button>
        </span>
      </div>

      <div className={css.suggestRows}>
        {suggestion.suggestions.map((row) => (
          <button
            key={row.questionId}
            type="button"
            className={css.suggestRow}
            disabled={busy}
            title={row.matched.length > 0 ? `${t('suggest.why')}: ${row.matched.join(', ')}` : ''}
            onClick={() => onAccept(row.questionId, stance)}
          >
            <span className={css.suggestScore}>{Math.round(row.score * 100)}</span>
            <span className={css.suggestText}>{row.text}</span>
          </button>
        ))}
      </div>

      <div className={css.suggestFoot}>
        <button type="button" className={css.pageBtn} disabled={busy} onClick={onReject}>
          {t('suggest.none')}
        </button>
        <span className={css.statsSub}>
          {suggestion.via === 'model' ? t('suggest.viaModel') : t('suggest.viaLexical')}
        </span>
      </div>
    </div>
  )
}
