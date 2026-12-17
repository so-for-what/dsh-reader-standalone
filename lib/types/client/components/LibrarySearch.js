import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Whole-library content search: a search box living at the top of the library
 * tree. Type a description or a few keywords ("大概内容") to search every
 * readable file under the current workspace's `library/` (PDFs + markdown
 * notes). Results open the article and jump to the matching page.
 *
 * The host streams SSE frames: progress while the per-workspace index is
 * lazily built (text extraction + optional AI summaries), then the ranked
 * hits. The AI layer (per-article summaries + a query-time rerank) is on by
 * default and can be toggled off here; the base keyword + character-vector
 * ranking works without it.
 * @module dsh-reader/client/components/LibrarySearch
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { t } from "../locales.js";
import css from '../styles/reader.module.css';
const MODE_KEY_SEP = '\u0000';
/** Pick the model the search AI layer uses, mirroring the AI sidebar default. */
function preferredModelKey(list) {
    if (list.length === 0)
        return '';
    const exact = list.find((model) => model.id === 'deepseek-v4-flash-ascend');
    if (exact !== undefined)
        return `${exact.provider}${MODE_KEY_SEP}${exact.id}`;
    const ascend = list.find((model) => model.id.includes('ascend') && !model.id.endsWith('ascend1'));
    if (ascend !== undefined)
        return `${ascend.provider}${MODE_KEY_SEP}${ascend.id}`;
    return `${list[0].provider}${MODE_KEY_SEP}${list[0].id}`;
}
/** Whole-library content search widget for the library tree header. */
export function LibrarySearch({ store }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const [query, setQuery] = useState('');
    const [useAi, setUseAi] = useState(true);
    const [modelKey, setModelKey] = useState('');
    const [hits, setHits] = useState(null);
    const [status, setStatus] = useState('idle');
    const [progress, setProgress] = useState('');
    const [error, setError] = useState(null);
    const abortRef = useRef(null);
    useEffect(() => {
        let cancelled = false;
        void new ReaderApi().listModels().then((list) => {
            if (!cancelled)
                setModelKey(preferredModelKey(list));
        });
        return () => { cancelled = true; };
    }, []);
    // A workspace switch invalidates results and pending work.
    useEffect(() => {
        abortRef.current?.abort();
        setHits(null);
        setStatus('idle');
        setError(null);
        setProgress('');
    }, [state.root, store]);
    const run = useCallback(async () => {
        const q = query.trim();
        if (q === '' || state.root === '' || modelKey === '')
            return;
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        const sep = modelKey.indexOf(MODE_KEY_SEP);
        const provider = modelKey.slice(0, sep);
        const model = modelKey.slice(sep + 1);
        setStatus('searching');
        setHits(null);
        setError(null);
        setProgress('');
        try {
            for await (const event of new ReaderApi().searchLibrary({ cwd: state.root, query: q, useAi, provider, model }, controller.signal)) {
                if (event == null)
                    continue;
                if (event.kind === 'progress') {
                    setStatus('building');
                    setProgress(event.message);
                }
                else if (event.kind === 'result') {
                    setHits(event.result.hits);
                    setStatus('done');
                }
                else if (event.kind === 'error') {
                    setError(event.message);
                    setStatus('error');
                }
            }
        }
        catch (caught) {
            if (!controller.signal.aborted) {
                setError(caught instanceof Error ? caught.message : String(caught));
                setStatus('error');
            }
        }
        finally {
            if (abortRef.current === controller)
                abortRef.current = null;
        }
    }, [query, state.root, modelKey, useAi]);
    const onKeyDown = (event) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing)
            return;
        void run();
    };
    /** Open a hit and, for PDFs, jump to its first matching page. */
    const openHit = useCallback((hit) => {
        store.openPdf(hit.rel);
        const first = hit.matchedPages[0];
        if (hit.kind === 'pdf' && first !== undefined && first.page > 0) {
            store.goToPage(first.page);
        }
    }, [store]);
    return (_jsxs("div", { className: css.searchLib, children: [_jsxs("div", { className: css.searchLibRow, children: [_jsx("input", { className: css.searchLibInput, value: query, onChange: (event) => setQuery(event.target.value), onKeyDown: onKeyDown, placeholder: t('searchLib.placeholder'), spellCheck: false }), _jsx("button", { type: "button", className: css.searchLibBtn, disabled: status === 'searching' || query.trim() === '' || modelKey === '', onClick: () => void run(), children: status === 'searching' ? t('searchLib.searching') : t('searchLib.search') })] }), _jsxs("label", { className: css.searchLibAiRow, children: [_jsx("input", { type: "checkbox", checked: useAi, onChange: (event) => setUseAi(event.target.checked) }), _jsx("span", { children: t('searchLib.aiLabel') })] }), status === 'building' && _jsx("div", { className: css.searchLibProgress, children: progress || t('searchLib.building') }), error !== null && _jsx("div", { className: css.searchLibError, children: error }), status === 'done' && (hits === null || hits.length === 0
                ? _jsx("div", { className: css.searchLibEmpty, children: t('searchLib.noMatch') })
                : (_jsx("div", { className: css.searchLibResults, children: hits.map((hit) => (_jsxs("button", { type: "button", className: css.searchLibHit, onClick: () => openHit(hit), children: [_jsxs("div", { className: css.searchLibHitHead, children: [_jsx("span", { className: css.searchLibBadge, children: hit.kind === 'pdf' ? 'PDF' : 'MD' }), _jsx("span", { className: css.searchLibTitle, children: hit.title }), hit.aiRanked && _jsx("span", { className: css.searchLibAiTag, children: "AI" })] }), hit.aiNote !== undefined && hit.aiNote !== '' && _jsx("div", { className: css.searchLibNote, children: hit.aiNote }), hit.summary !== undefined && hit.summary !== '' && _jsx("div", { className: css.searchLibSummary, children: hit.summary }), hit.matchedPages.map((match, index) => (_jsxs("div", { className: css.searchLibSnippet, children: [match.page > 0 ? `P${match.page} · ` : '', match.snippet] }, index)))] }, hit.rel))) })))] }));
}
