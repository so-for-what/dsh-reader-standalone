import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Notes panel: only the explicit comment annotations (批注) of the current
 * PDF. Highlights and underlines live on the page itself and are toggled by
 * re-selecting the text, so they never appear in this list.
 * @module dsh-reader/client/components/NotesPanel
 */
import { useState, useSyncExternalStore } from 'react';
import { t } from "../locales.js";
import css from '../styles/reader.module.css';
/** The current PDF's comment list (no highlight/underline rows), collapsible. */
export function NotesPanel({ store }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const comments = state.annotations.filter((annotation) => annotation.kind === 'comment');
    const [collapsed, setCollapsed] = useState(false);
    return (_jsxs("div", { className: css.notes, children: [_jsxs("button", { type: "button", className: css.notesTitle, onClick: () => setCollapsed((value) => !value), children: [_jsx("span", { children: t('note.listTitle') }), _jsx("span", { className: css.notesCount, children: comments.length }), _jsx("span", { className: css.notesToggle, children: collapsed ? '›' : '⌄' })] }), !collapsed && (comments.length === 0
                ? _jsx("div", { className: css.notesEmpty, children: t('note.empty') })
                : comments.map((annotation) => (_jsxs("div", { className: css.noteItem, role: "button", title: t('note.jumpHint'), onClick: () => store.jumpToAnnotation(annotation.id, annotation.page), children: [_jsxs("div", { className: css.notePage, children: [t('mark.comment'), _jsxs("span", { className: css.notePageNum, children: ["P", annotation.page] })] }), _jsx("div", { className: css.noteComment, children: annotation.comment ?? '' }), _jsx("button", { type: "button", className: css.noteDelete, onClick: (event) => { event.stopPropagation(); void store.removeAnnotation(annotation.id); }, children: t('note.delete') })] }, annotation.id))))] }));
}
