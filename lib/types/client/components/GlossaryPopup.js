import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Glossary popup: opened from the in-page selection toolbar ("术语"). It looks
 * the selected text up in the workspace-wide glossary, shows any matching
 * entries, and lets you add the selection as a new term (definition typed or
 * AI-generated via the new 'define' ask mode). Cross-article: one table per
 * workspace, so the same concept is defined once and reused everywhere.
 * @module dsh-reader/client/components/GlossaryPopup
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ReaderApi } from "../api.js";
import { matchGlossary, normalizeTerm } from "../../core/glossary.js";
import { t } from "../locales.js";
import css from '../styles/reader.module.css';
import { preferredModelKey, splitModelKey } from "../model-select.js";
/** Small glossary popup anchored over the selection. */
export function GlossaryPopup({ root, selection, onClose }) {
    const apiRef = useRef(null);
    apiRef.current ??= new ReaderApi();
    const [entries, setEntries] = useState([]);
    const [models, setModels] = useState([]);
    const [modelKey, setModelKey] = useState('');
    const [term, setTerm] = useState(selection.trim());
    const [definition, setDefinition] = useState('');
    const [aliases, setAliases] = useState('');
    const [notice, setNotice] = useState(null);
    const [defining, setDefining] = useState(false);
    const abortRef = useRef(null);
    const refresh = useCallback(async () => {
        if (root === '')
            return;
        const result = await apiRef.current.glossaryList(root);
        if (result.ok)
            setEntries(result.value);
    }, [root]);
    useEffect(() => {
        void refresh();
        void apiRef.current.listModels().then((list) => {
            setModels(list);
            setModelKey(preferredModelKey(list));
        });
    }, [refresh]);
    useEffect(() => () => { abortRef.current?.abort(); }, []);
    const matched = matchGlossary(entries, term);
    const exact = normalizeTerm(selection.trim()) !== '' && matched.some((entry) => normalizeTerm(entry.term) === normalizeTerm(selection.trim()));
    const aiDefine = useCallback(async () => {
        if (root === '' || modelKey === '' || term.trim() === '' || defining)
            return;
        const split = splitModelKey(modelKey);
        if (split === null)
            return;
        const controller = new AbortController();
        abortRef.current = controller;
        setDefining(true);
        setDefinition('');
        try {
            for await (const event of apiRef.current.ask({ provider: split.provider, model: split.model, mode: 'define', text: term.trim() }, controller.signal)) {
                if (event == null)
                    continue;
                if (event.kind === 'delta')
                    setDefinition((prev) => prev + event.text);
                else if (event.kind === 'error')
                    setNotice(event.message);
            }
        }
        catch (caught) {
            if (!controller.signal.aborted)
                setNotice(caught instanceof Error ? caught.message : String(caught));
        }
        finally {
            abortRef.current = null;
            setDefining(false);
        }
    }, [root, modelKey, term, defining]);
    const save = useCallback(async () => {
        if (root === '' || term.trim() === '' || definition.trim() === '')
            return;
        const aliasesList = aliases.split(/[,，]/).map((s) => s.trim()).filter((s) => s !== '');
        const result = await apiRef.current.glossaryUpsert(root, term.trim(), definition.trim(), aliasesList);
        if (result.ok) {
            setNotice(t('glossary.saved'));
            await refresh();
        }
        else {
            setNotice(result.error.message);
        }
    }, [root, term, definition, aliases, refresh]);
    const remove = useCallback(async (entryTerm) => {
        if (root === '')
            return;
        await apiRef.current.glossaryRemove(root, entryTerm);
        await refresh();
    }, [root, refresh]);
    return (_jsx("div", { className: css.glossaryOverlay, "data-glossary-overlay": "", onClick: onClose, children: _jsxs("div", { className: css.glossaryPop, onClick: (event) => event.stopPropagation(), children: [_jsxs("div", { className: css.commentPopHeader, children: [_jsx("span", { children: t('glossary.title') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] }), matched.length > 0 && (_jsx("div", { className: css.glossaryMatches, children: matched.map((entry) => (_jsxs("div", { className: css.glossaryMatch, children: [_jsxs("div", { className: css.glossaryMatchHead, children: [_jsx("span", { className: css.glossaryTerm, children: entry.term }), _jsx("button", { type: "button", className: css.noteDelete, onClick: () => void remove(entry.term), children: t('note.delete') })] }), _jsx("div", { className: css.glossaryDef, children: entry.definition }), entry.aliases !== undefined && entry.aliases.length > 0 && (_jsxs("div", { className: css.glossaryAliases, children: [t('glossary.aliases'), ": ", entry.aliases.join('，')] }))] }, entry.term))) })), (!matched.length || !exact) && (_jsxs("div", { className: css.glossaryAdd, children: [_jsxs("div", { className: css.glossaryField, children: [_jsx("span", { className: css.aiScopeLabel, children: t('glossary.term') }), _jsx("input", { className: css.glossaryInput, value: term, onChange: (event) => setTerm(event.target.value), spellCheck: false }), _jsx("button", { type: "button", className: css.pageBtn, disabled: defining || modelKey === '' || term.trim() === '', onClick: () => void aiDefine(), children: defining ? t('ai.running') : t('glossary.aiDefine') })] }), _jsxs("div", { className: css.glossaryField, children: [_jsx("span", { className: css.aiScopeLabel, children: t('glossary.definition') }), _jsx("textarea", { className: css.glossaryTextarea, value: definition, onChange: (event) => setDefinition(event.target.value), placeholder: t('glossary.definePlaceholder'), spellCheck: false })] }), _jsxs("div", { className: css.glossaryField, children: [_jsx("span", { className: css.aiScopeLabel, children: t('glossary.aliases') }), _jsx("input", { className: css.glossaryInput, value: aliases, onChange: (event) => setAliases(event.target.value), placeholder: t('glossary.aliasesPlaceholder'), spellCheck: false })] }), _jsx("div", { className: css.glossaryActions, children: _jsx("button", { type: "button", className: css.selBtn, disabled: term.trim() === '' || definition.trim() === '', onClick: () => void save(), children: t('glossary.saveTerm') }) })] })), notice !== null && _jsx("div", { className: css.glossaryNotice, children: notice })] }) }));
}
