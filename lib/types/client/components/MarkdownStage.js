import { jsxs as _jsxs, jsx as _jsx, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Markdown stage: viewer + in-place source editor for the `.md` files that
 * live next to the PDFs in the library (reviews / notes). The rendered view
 * shares the reader's MarkdownRenderer (GFM tables, fenced code, KaTeX math,
 * images), while editing stays a raw-source textarea that writes back the
 * markdown source. Selection is forwarded to the library store so the AI
 * sidebar can reuse the same selection quoting as the PDF stage.
 * @module dsh-reader/client/components/MarkdownStage
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { t } from "../locales.js";
import css from '../styles/reader.module.css';
import { MarkdownRenderer } from "./MarkdownRenderer.js";
/** The markdown viewer stage (library .md files). */
export function MarkdownStage({ store, onOpenAi }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const root = state.root;
    const path = state.selected;
    const bodyRef = useRef(null);
    const [text, setText] = useState(null);
    const [error, setError] = useState(null);
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState('');
    const [saving, setSaving] = useState(false);
    const lastPathRef = useRef(null);
    useEffect(() => {
        if (root === '' || path === null)
            return undefined;
        let cancelled = false;
        const api = new ReaderApi();
        lastPathRef.current = path;
        setText(null);
        setError(null);
        setEditing(false);
        const load = async () => {
            try {
                const content = await api.fetchText(root, path);
                if (cancelled)
                    return;
                setText(content);
            }
            catch (err) {
                if (!cancelled)
                    setError(err instanceof Error ? err.message : String(err));
            }
        };
        void load();
        return () => { cancelled = true; };
    }, [root, path, store]);
    // Forward page-local selections so the AI sidebar can quote them.
    const onMouseUp = () => {
        if (editing)
            return;
        const selection = window.getSelection();
        const quote = selection === null ? '' : selection.toString().trim();
        store.setSelection(quote, 0);
        window.getSelection()?.removeAllRanges();
    };
    const startEdit = () => {
        setDraft(text ?? '');
        setEditing(true);
    };
    const save = async () => {
        if (path === null)
            return;
        setSaving(true);
        const ok = await store.saveMarkdown(path, draft);
        setSaving(false);
        if (ok) {
            // Re-read instead of trusting the draft: the host may have rewritten the
            // text on the way in (saving 评价.md syncs its two halves of the one-line
            // verdict), and showing the pre-write draft would make the user think the
            // file says something it does not.
            let stored = draft;
            try {
                stored = await new ReaderApi().fetchText(root, path);
            }
            catch {
                stored = draft;
            }
            setText(stored);
            setEditing(false);
        }
    };
    if (error !== null) {
        return _jsxs("div", { className: css.stageEmpty, children: [t('stage.error'), '\u2002', error] });
    }
    if (text === null) {
        return _jsx("div", { className: css.stageEmpty, children: t('stage.loading') });
    }
    return (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.stageBar, children: [_jsx("span", { className: css.mdTitle, children: state.selectedName }), _jsx("span", { className: css.stageSpacer }), editing
                        ? (_jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: css.pageBtn, disabled: saving, onClick: () => void save(), children: saving ? t('note.saving') : t('note.save') }), _jsx("button", { type: "button", className: css.pageBtn, disabled: saving, onClick: () => { setEditing(false); setDraft(''); }, children: t('note.cancel') })] }))
                        : (_jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: css.pageBtn, onClick: startEdit, children: t('markdown.edit') }), _jsx("button", { type: "button", className: css.pageBtn, onClick: onOpenAi, children: t('ai.title') })] }))] }), editing
                ? (_jsx("div", { className: css.mdEditBody, children: _jsx("textarea", { className: css.mdEditArea, value: draft, autoFocus: true, onChange: (event) => setDraft(event.target.value), spellCheck: false }) }))
                : (_jsx("div", { className: css.stageBody, ref: bodyRef, onMouseUp: onMouseUp, children: _jsx("div", { className: css.mdDocument, children: _jsx(MarkdownRenderer, { markdown: text }) }) }))] }));
}
