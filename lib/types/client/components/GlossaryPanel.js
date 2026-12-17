import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Glossary panel: browse / search / edit the workspace-wide term→definition
 * table. Terms are normalized so the same concept lives in one entry; aliases
 * support alternative spellings. Export copies the whole glossary as
 * markdown. Backed by the gated /dsh-reader/glossary routes (feature D).
 * @module dsh-reader/client/components/GlossaryPanel
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { normalizeTerm, toGlossaryMarkdown } from "../../core/glossary.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
/** Full glossary browsing/editing panel. */
export function GlossaryPanel({ store, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const apiRef = useRef(null);
    apiRef.current ??= new ReaderApi();
    const [entries, setEntries] = useState([]);
    const [filter, setFilter] = useState('');
    const [editing, setEditing] = useState({});
    const [newTerm, setNewTerm] = useState('');
    const [newDefinition, setNewDefinition] = useState('');
    const [newAliases, setNewAliases] = useState('');
    const [notice, setNotice] = useState(null);
    const [copied, setCopied] = useState(false);
    const dialogSizing = useDialogSizing('dsh-reader:glossary-dialog-size');
    const refresh = useCallback(async () => {
        if (state.root === '')
            return;
        const result = await new ReaderApi().glossaryList(state.root);
        if (result.ok)
            setEntries(result.value);
    }, [state.root]);
    useEffect(() => { void refresh(); }, [refresh]);
    const filtered = filter.trim() === ''
        ? entries
        : entries.filter((entry) => entry.term.includes(filter.trim()) || entry.definition.includes(filter.trim()) || (entry.aliases ?? []).some((alias) => alias.includes(filter.trim())));
    const saveEdit = useCallback(async (term) => {
        const draft = editing[term];
        if (draft === undefined || state.root === '')
            return;
        const result = await apiRef.current.glossaryUpsert(state.root, term, draft.definition, draft.aliases.split(/[,，]/).map((s) => s.trim()).filter((s) => s !== ''));
        if (result.ok) {
            setEditing((prev) => { const next = { ...prev }; delete next[term]; return next; });
            await refresh();
        }
        else {
            setNotice(result.error.message);
        }
    }, [editing, state.root, refresh]);
    const remove = useCallback(async (term) => {
        if (state.root === '')
            return;
        await apiRef.current.glossaryRemove(state.root, term);
        await refresh();
    }, [state.root, refresh]);
    const add = useCallback(async () => {
        if (state.root === '' || newTerm.trim() === '' || newDefinition.trim() === '')
            return;
        const result = await apiRef.current.glossaryUpsert(state.root, newTerm.trim(), newDefinition.trim(), newAliases.split(/[,，]/).map((s) => s.trim()).filter((s) => s !== ''));
        if (result.ok) {
            setNewTerm('');
            setNewDefinition('');
            setNewAliases('');
            setNotice('');
            await refresh();
        }
        else {
            setNotice(result.error.message);
        }
    }, [state.root, newTerm, newDefinition, newAliases, refresh]);
    const exportMd = useCallback(() => {
        void navigator.clipboard?.writeText(toGlossaryMarkdown(entries)).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
        });
    }, [entries]);
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.glossaryDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('glossary.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), _jsxs("div", { className: css.aiBar, children: [_jsx("input", { className: css.aiQuestion, value: filter, onChange: (event) => setFilter(event.target.value), placeholder: t('glossary.filterPlaceholder'), spellCheck: false }), _jsx("span", { className: css.glossaryCount, children: fill(t('glossary.count'), { n: entries.length }) }), _jsx("button", { type: "button", className: css.aiCopyBtn, onClick: exportMd, children: copied ? t('ai.copied') : t('glossary.export') })] }), _jsxs("div", { className: css.glossaryAddRow, children: [_jsx("input", { className: css.aiPageInput, value: newTerm, onChange: (event) => setNewTerm(event.target.value), placeholder: t('glossary.term'), spellCheck: false }), _jsx("input", { className: css.aiQuestion, value: newDefinition, onChange: (event) => setNewDefinition(event.target.value), placeholder: t('glossary.definition'), spellCheck: false }), _jsx("button", { type: "button", className: css.selBtn, disabled: newTerm.trim() === '' || newDefinition.trim() === '', onClick: () => void add(), children: t('glossary.add') })] }), notice !== null && _jsx("div", { className: css.aiError, children: notice }), _jsxs("div", { className: css.glossaryList, children: [filtered.length === 0 && _jsx("div", { className: css.notesEmpty, children: t('glossary.empty') }), filtered.map((entry) => {
                            const draft = editing[entry.term];
                            return (_jsxs("div", { className: css.glossaryItem, children: [_jsxs("div", { className: css.glossaryItemHead, children: [_jsx("span", { className: css.glossaryTerm, children: entry.term }), _jsxs("div", { className: css.glossaryItemActions, children: [draft !== undefined ? (_jsx("button", { type: "button", className: css.selBtn, onClick: () => void saveEdit(entry.term), children: t('glossary.saveTerm') })) : (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => setEditing((prev) => ({ ...prev, [entry.term]: { definition: entry.definition, aliases: (entry.aliases ?? []).join('，') } })), children: t('glossary.edit') })), _jsx("button", { type: "button", className: css.noteDelete, onClick: () => void remove(entry.term), children: t('note.delete') })] })] }), draft === undefined ? (_jsx("div", { className: css.glossaryDef, children: entry.definition })) : (_jsxs("div", { className: css.glossaryEditBox, children: [_jsx("textarea", { className: css.glossaryTextarea, value: draft.definition, onChange: (event) => setEditing((prev) => ({ ...prev, [entry.term]: { ...draft, definition: event.target.value } })), spellCheck: false }), _jsx("input", { className: css.glossaryInput, value: draft.aliases, onChange: (event) => setEditing((prev) => ({ ...prev, [entry.term]: { ...draft, aliases: event.target.value } })), placeholder: t('glossary.aliasesPlaceholder'), spellCheck: false })] })), draft === undefined && entry.aliases !== undefined && entry.aliases.length > 0 && (_jsxs("div", { className: css.glossaryAliases, children: [t('glossary.aliases'), ": ", entry.aliases.join('，')] }))] }, normalizeTerm(entry.term)));
                        })] }), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
