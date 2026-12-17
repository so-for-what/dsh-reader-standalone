import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Reader entry in the sidebar foot, registered into the shell's
 * `sidebar.footer.action` seat — the same seat model-vitals uses, so the shell
 * owns the row chrome and the wide/rail switch instead of a DOM-injected row
 * healing itself through a MutationObserver.
 * @module dsh-reader/client/ReaderEntry
 */
import { useSyncExternalStore } from 'react';
import { READER_ICON } from "./icons.js";
import { t } from "./locales.js";
import css from './styles/reader.module.css';
/**
 * Render the reader entry row.
 * @param props - the open controller plus the shell's column state.
 * @returns the entry button.
 */
export function ReaderEntry({ controller, wide }) {
    const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    return (_jsxs("button", { type: "button", className: css.entry, "data-active": state.open ? 'true' : undefined, title: t('entry.tooltip'), "aria-label": t('entry.label'), onClick: () => controller.toggle(), children: [_jsx("span", { className: css.entryIcon, dangerouslySetInnerHTML: { __html: READER_ICON } }), wide ? _jsx("span", { className: css.entryLabel, children: t('entry.label') }) : null] }));
}
