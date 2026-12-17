import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * References panel: shows the parsed reference list of the open PDF, plus a
 * “cited by” tab tracking downstream — who cites this paper. Beyond browsing,
 * the references tab lets you:
 *   - 快速筛选: a live filter box narrows the list by title / author / venue
 *     / year so the handful of refs relevant to you surface instantly;
 *   - 下载: entries carrying an arXiv id can be downloaded straight into
 *     library/tmp/ (same naming convention as find-papers);
 *   - 在线打开 / 复制 BibTeX / 找相似: Scholar search, deterministic BibTeX,
 *     and feeding a title into the recommender, as before.
 * The cited-by tab answers “who cites this paper”:
 *   - 库内被引: free / offline — reverse edges of the in-library citation
 *     graph (the citing paper's reference text matched this title), each row
 *     opens the citing PDF in the reader;
 *   - 全网被引: optional / networked — an OpenAlex lookup (free, no key)
 *     locates this paper by title (confidence-checked) and lists the open-web
 *     works that cite it, each row opens online or seeds “find papers”.
 * When no "References" heading is found (scanned / unstructured PDFs) the host
 * still recovers a numbered list via a fallback heuristic and the panel says
 * which mode it used.
 * @module dsh-reader/client/components/ReferencesPanel
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { arxivIdIn, entryLink, referenceMatchesFilter, scholarSearchUrl, toBibtex } from "../../core/references.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
/** The open PDF's reference list + cited-by, one action button set per entry. */
export function ReferencesPanel({ store, pdf, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const [tab, setTab] = useState('refs');
    const [list, setList] = useState(null);
    const [filter, setFilter] = useState('');
    const [error, setError] = useState(null);
    const [copied, setCopied] = useState(null);
    const [downloading, setDownloading] = useState(false);
    const [saved, setSaved] = useState({});
    const [skipped, setSkipped] = useState({});
    const dialogSizing = useDialogSizing('dsh-reader:references-dialog-size');
    useEffect(() => {
        let cancelled = false;
        if (state.root === '' || pdf === '')
            return undefined;
        void new ReaderApi().references(state.root, pdf).then((result) => {
            if (cancelled)
                return;
            if (result.ok)
                setList(result.value);
            else
                setError(result.error.message);
        }).catch((caught) => {
            if (!cancelled)
                setError(caught instanceof Error ? caught.message : String(caught));
        });
        return () => { cancelled = true; };
    }, [state.root, pdf]);
    const copyBibtex = useCallback((entry) => {
        void navigator.clipboard?.writeText(toBibtex(entry)).then(() => {
            setCopied(entry.raw.slice(0, 40));
            window.setTimeout(() => setCopied(null), 1500);
        });
    }, []);
    const seedSimilar = useCallback((entry) => {
        // “加入找文章”: seed the recommender from one exact citation title. The
        // target is precise (one / a few papers), so it runs in 'precise' mode:
        // a single round, no translation, and richer per-candidate notes.
        const title = entry.title !== '' ? entry.title : entry.raw;
        store.requestSimilar(title, 'precise');
    }, [store]);
    const download = useCallback(async (entry) => {
        if (state.root === '' || downloading)
            return;
        setDownloading(true);
        setError(null);
        try {
            const result = await new ReaderApi().downloadReference(state.root, entry);
            if (!result.ok) {
                setError(result.error.message);
            }
            else if (result.value.downloadedPath !== null) {
                setSaved((prev) => ({ ...prev, [entry.index]: { path: result.value.downloadedPath } }));
                setSkipped((prev) => { const next = { ...prev }; delete next[entry.index]; return next; });
            }
            else if (result.value.skippedReason !== null && result.value.skippedReason !== 'no-arxiv-id') {
                setSkipped((prev) => ({ ...prev, [entry.index]: result.value.skippedReason }));
            }
        }
        catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught));
        }
        finally {
            setDownloading(false);
        }
    }, [state.root, downloading]);
    const openDownloaded = useCallback((path) => {
        store.openPdf(path);
    }, [store]);
    const entries = list?.entries ?? [];
    const filtered = filter === '' ? entries : entries.filter((entry) => referenceMatchesFilter(entry, filter));
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.referencesDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('refs.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiModeBtn, onClick: () => setTab('refs'), children: t('refs.tabRefs') }), _jsx("button", { type: "button", className: css.aiModeBtn, onClick: () => setTab('cited'), children: t('refs.tabCited') }), _jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), error !== null && _jsx("div", { className: css.aiError, children: error }), tab === 'refs' && (_jsxs(_Fragment, { children: [list === null && error === null && _jsx("div", { className: css.notesEmpty, children: t('tree.loading') }), list !== null && entries.length === 0 && (_jsx("div", { className: css.notesEmpty, children: list.found === 'none' ? t('refs.emptyScanned') : t('refs.empty') })), list !== null && entries.length > 0 && (_jsxs("div", { className: css.refsBody, children: [list.found === 'like' && _jsx("div", { className: css.refsFallbackHint, children: t('refs.fallbackHint') }), _jsx("div", { className: css.aiMdHint, children: t('refs.hint') }), _jsx("input", { className: css.searchInput, value: filter, onChange: (event) => setFilter(event.target.value), placeholder: t('refs.filterPlaceholder'), spellCheck: false }), _jsx("div", { className: css.refsCount, children: fill(t('refs.count'), { total: entries.length, shown: filtered.length }) }), filtered.length === 0 && filter !== '' && _jsx("div", { className: css.notesEmpty, children: fill(t('refs.noMatch'), { q: filter }) }), filtered.map((entry) => {
                                    const id = arxivIdIn(entry.raw);
                                    const link = entryLink(entry.raw);
                                    const shownTitle = entry.title !== '' ? entry.title : entry.raw.slice(0, 120);
                                    const savedPath = saved[entry.index];
                                    const skipReason = skipped[entry.index];
                                    return (_jsxs("div", { className: css.refsItem, children: [_jsxs("div", { className: css.refsItemMeta, children: [_jsxs("span", { className: css.refsIndex, children: ["[", entry.index, "]"] }), entry.authors !== '' && _jsxs("span", { children: [entry.authors, entry.year !== '' ? `, ${entry.year}` : ''] }), entry.venue !== '' && _jsx("span", { className: css.refsVenue, children: entry.venue })] }), _jsx("div", { className: css.refsItemTitle, children: shownTitle }), _jsxs("div", { className: css.aiBar, children: [link !== '' && (_jsx("a", { className: css.recommendOpen, href: link, target: "_blank", rel: "noreferrer", children: t('refs.openLink') })), _jsx("a", { className: css.recommendOpen, href: scholarSearchUrl(shownTitle), target: "_blank", rel: "noreferrer", children: t('refs.searchOnline') }), id !== '' && (_jsx("a", { className: css.recommendOpen, href: `https://arxiv.org/abs/${id}`, target: "_blank", rel: "noreferrer", children: t('refs.arxiv') })), savedPath !== undefined ? (_jsxs("button", { type: "button", className: css.pageBtn, onClick: () => openDownloaded(savedPath.path), children: [t('recommend.saved'), ": ", savedPath.path] })) : id !== '' ? (_jsx("button", { type: "button", className: css.pageBtn, disabled: downloading, onClick: () => void download(entry), children: downloading ? t('recommend.downloading') : t('refs.download') })) : null, skipReason !== undefined && _jsx("span", { className: css.recommendSkipped, children: skipReason }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => copyBibtex(entry), children: copied === entry.raw.slice(0, 40) ? t('ai.copied') : t('refs.copyBibtex') }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => seedSimilar(entry), children: t('refs.seedSimilar') })] })] }, `${entry.index}-${entry.raw.slice(0, 40)}`));
                                })] }))] })), tab === 'cited' && _jsx(CitedByView, { store: store, pdf: pdf }), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
/** The cited-by (downstream) tab: who cites this paper. */
function CitedByView({ store, pdf }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const [library, setLibrary] = useState(null);
    const [online, setOnline] = useState(null);
    const [querying, setQuerying] = useState(false);
    const [error, setError] = useState(null);
    const [title, setTitle] = useState(defaultTitleOf(pdf));
    // In-library reverse citations load automatically (free / offline).
    useEffect(() => {
        let cancelled = false;
        if (state.root === '')
            return undefined;
        void new ReaderApi().citedByLibrary(state.root, pdf).then((result) => {
            if (cancelled)
                return;
            if (result.ok)
                setLibrary(result.value.items);
            else
                setError(result.error.message);
        }).catch((caught) => {
            if (!cancelled)
                setError(caught instanceof Error ? caught.message : String(caught));
        });
        return () => { cancelled = true; };
    }, [state.root, pdf]);
    const runOnline = useCallback(async (query) => {
        if (state.root === '' || query.trim() === '' || querying)
            return;
        setQuerying(true);
        setError(null);
        setOnline(null);
        try {
            const result = await new ReaderApi().citedByOnline(state.root, query);
            if (result.ok)
                setOnline(result.value);
            else
                setError(`${t('cited.onlineError')}: ${result.error.message}`);
        }
        catch (caught) {
            setError(`${t('cited.onlineError')}: ${caught instanceof Error ? caught.message : String(caught)}`);
        }
        finally {
            setQuerying(false);
        }
    }, [state.root, querying]);
    const openPdf = useCallback((rel) => {
        store.openPdf(rel);
    }, [store]);
    const seedSimilar = useCallback((item) => {
        store.requestSimilar(item.title, 'precise');
    }, [store]);
    return (_jsxs("div", { className: css.refsBody, children: [_jsx("div", { className: css.aiMdHint, children: t('cited.libraryHint') }), _jsx("div", { className: css.refsCount, children: fill(t('cited.libraryTitle'), { n: library === null ? '…' : library.length }) }), library === null && error === null && _jsx("div", { className: css.notesEmpty, children: t('tree.loading') }), library !== null && library.length === 0 && _jsx("div", { className: css.notesEmpty, children: t('cited.libraryEmpty') }), library !== null && library.length > 0 && library.map((item) => (_jsxs("button", { type: "button", className: css.citedLibItem, onClick: () => openPdf(item.rel), children: [_jsx("div", { className: css.refsItemTitle, children: item.title }), item.via !== undefined && item.via !== '' && _jsx("div", { className: css.refsItemMeta, children: item.via.slice(0, 160) })] }, item.rel))), _jsxs("div", { className: css.citedOnlineHead, children: [_jsx("span", { children: t('cited.onlineTitle') }), _jsx("span", { className: css.aiMdHint, children: t('cited.onlineHint') })] }), _jsxs("div", { className: css.aiBar, children: [_jsx("input", { className: css.searchInput, value: title, onChange: (event) => setTitle(event.target.value), placeholder: t('cited.queryPlaceholder'), spellCheck: false }), _jsx("button", { type: "button", className: css.pageBtn, disabled: querying, onClick: () => void runOnline(title), children: querying ? t('cited.querying') : t('cited.autoQuery') })] }), online !== null && (online.located !== null ? (_jsxs(_Fragment, { children: [_jsx("div", { className: css.refsCount, children: fill(t('cited.queried'), { located: online.located.title, n: online.items.length }) }), online.items.length === 0 && _jsx("div", { className: css.notesEmpty, children: t('cited.empty') }), online.items.map((item) => (_jsxs("div", { className: css.refsItem, children: [_jsxs("div", { className: css.refsItemMeta, children: [_jsx("span", { children: item.year !== '' ? fill(t('cited.yearPrefix'), { year: item.year }) : '' }), item.citedByCount !== '' && _jsx("span", { className: css.refsVenue, children: fill(t('cited.citedByCount'), { n: item.citedByCount }) })] }), _jsx("div", { className: css.refsItemTitle, children: item.title }), _jsxs("div", { className: css.aiBar, children: [(item.doi !== '' || item.url !== '') && (_jsx("a", { className: css.recommendOpen, href: item.doi !== '' ? item.doi : item.url, target: "_blank", rel: "noreferrer", children: t('cited.openOnline') })), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => seedSimilar(item), children: t('cited.seedSimilar') })] })] }, item.openalexId)))] })) : (_jsx("div", { className: css.notesEmpty, children: t('cited.notFound') })))] }));
}
/** Default OpenAlex query title: the PDF basename without extension. */
function defaultTitleOf(pdf) {
    const base = pdf.split('/').pop() ?? pdf;
    return base.replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').trim();
}
