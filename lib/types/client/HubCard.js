import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Reader card inside the Tools panel: the same open action as the sidebar
 * entry, presented in the plugin hub's grid so the reader can also be reached
 * from the collected tool list.
 * @module dsh-reader/client/HubCard
 */
import { useSyncExternalStore } from 'react';
import { READER_ICON } from "./icons.js";
import { t } from "./locales.js";
import css from './styles/reader.module.css';
/**
 * Render the reader's Tools-panel card.
 * @param props - the open controller.
 * @returns the card button.
 */
export function ReaderHubCard({ controller }) {
    const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    return (_jsxs("button", { type: "button", className: css.hubCard, "data-active": state.open ? 'true' : undefined, title: t('entry.tooltip'), onClick: () => controller.toggle(), children: [_jsx("span", { className: css.hubCardIcon, dangerouslySetInnerHTML: { __html: READER_ICON } }), _jsx("span", { className: css.hubCardTitle, children: t('entry.label') }), _jsx("span", { className: css.hubCardDesc, children: t('entry.tooltip') })] }));
}
