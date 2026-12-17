import { jsxs as _jsxs, jsx as _jsx } from "react/jsx-runtime";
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
import { useState } from 'react';
import { t } from "../locales.js";
import css from '../styles/reader.module.css';
/** How long "later" hides one suggestion before it may resurface (ms). */
export const SUGGEST_SNOOZE_MS = 30 * 60 * 1000;
/** Non-modal research-question suggestion strip. */
export function SuggestBar({ suggestion, onAccept, onReject, onLater, busy = false }) {
    // Default stance stays the cautious one: "borrows" is the model-ish claim the
    // reader can still promote to "supports" later; we never preselect that.
    const [stance, setStance] = useState('borrows');
    const name = (suggestion.rel.split('/').pop() ?? suggestion.rel).replace(/\.pdf$/i, '');
    return (_jsxs("div", { className: css.suggestBar, role: "status", "aria-live": "polite", children: [_jsxs("div", { className: css.suggestHead, children: [_jsxs("span", { className: css.suggestTitle, title: suggestion.rel, children: [t('suggest.title'), " \u00B7 ", name] }), _jsxs("span", { className: css.suggestActions, children: [_jsxs("select", { className: css.suggestSelect, value: stance, disabled: busy, onChange: (event) => setStance(event.target.value), title: t('suggest.stanceHint'), children: [_jsx("option", { value: "borrows", children: t('map.stanceBorrows') }), _jsx("option", { value: "background", children: t('map.stanceBackground') })] }), _jsx("button", { type: "button", className: css.noteDelete, onClick: onLater, children: t('suggest.later') })] })] }), _jsx("div", { className: css.suggestRows, children: suggestion.suggestions.map((row) => (_jsxs("button", { type: "button", className: css.suggestRow, disabled: busy, title: row.matched.length > 0 ? `${t('suggest.why')}: ${row.matched.join(', ')}` : '', onClick: () => onAccept(row.questionId, stance), children: [_jsx("span", { className: css.suggestScore, children: Math.round(row.score * 100) }), _jsx("span", { className: css.suggestText, children: row.text })] }, row.questionId))) }), _jsxs("div", { className: css.suggestFoot, children: [_jsx("button", { type: "button", className: css.pageBtn, disabled: busy, onClick: onReject, children: t('suggest.none') }), _jsx("span", { className: css.statsSub, children: suggestion.via === 'model' ? t('suggest.viaModel') : t('suggest.viaLexical') })] })] }));
}
