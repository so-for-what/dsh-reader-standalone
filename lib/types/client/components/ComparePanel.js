import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Compare panel: read 2..4 PDFs side by side (one column each, same page
 * number synchronized) and fill a 方法/实验/贡献/局限 dimension table — each
 * cell is free text you can type, or one click to have the AI complete it
 * from the paper's full text (reuses the reader's template ask route). The
 * finished table can be copied as markdown or saved into `library/对比/`.
 *
 * Rendering reuses the reader's own PdfPage surface (canvas + text layer) in
 * read-only mode: armed=true, no comments, no selection/annotation wiring, so
 * the columns stay lightweight and safe.
 * @module dsh-reader/client/components/ComparePanel
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getDocument } from 'pdfjs-dist';
import { fileUrl, ReaderApi } from "../api.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
import { coupledModelSelect, groupModelsByProvider, MODEL_KEY_SEP, preferredModelKey, modelKeyOf, modelLabel, providerLabel, splitModelKey } from "../model-select.js";
import { PdfPage } from "./PdfPage.js";
import { compareDimensionsFor, assembleComparisonMarkdown, clampCompareSet, titleFromRel, } from "../compare-dimensions.js";
/** Display label key for one research-paper comparison dimension. */
const DIM_LABEL_KEYS = {
    method: 'ai.tpl.method',
    experiment: 'ai.tpl.experiment',
    contribution: 'ai.tpl.contribution',
    limitation: 'ai.tpl.limitation',
};
/** Display label key for one survey comparison dimension. */
const SURVEY_DIM_LABEL_KEYS = {
    survey_scope: 'ai.tpl.surveyScope',
    survey_taxonomy: 'ai.tpl.surveyTaxonomy',
    survey_comparison: 'ai.tpl.surveyComparison',
    survey_challenges: 'ai.tpl.surveyChallenges',
};
/** Label key for one dimension of a set (mirrors the template labels). */
function dimLabelKey(set, dim) {
    const table = set === 'survey' ? SURVEY_DIM_LABEL_KEYS : DIM_LABEL_KEYS;
    const key = table[dim];
    // Every set's dimensions are fully covered by its label table; the fallback
    // keeps a wrong-set or future key from crashing the render.
    return key ?? 'ai.tpl.background';
}
function fillKey(rel, dim) {
    return `${rel}\0${dim}`;
}
/** Side-by-side paper comparison + AI-filled dimension table. */
export function ComparePanel({ store, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const root = state.root;
    const papers = clampCompareSet(state.compareSet);
    const apiRef = useRef(null);
    apiRef.current ??= new ReaderApi();
    const abortRef = useRef(null);
    const [docs, setDocs] = useState({});
    const [failedRels, setFailedRels] = useState([]);
    const [docsError, setDocsError] = useState(null);
    const [page, setPage] = useState(1);
    const [fitScale, setFitScale] = useState(1);
    const [models, setModels] = useState([]);
    const [modelKey, setModelKey] = useState('');
    // The coupled provider→model selects derive from the same key the run path persists.
    const modelCoupling = coupledModelSelect(models, modelKey);
    const modelCouplingGroups = groupModelsByProvider(models);
    const [cells, setCells] = useState({});
    const [fills, setFills] = useState({});
    const [compareSet, setCompareSet] = useState('paper');
    const [fillMessage, setFillMessage] = useState('');
    const [saving, setSaving] = useState(false);
    const [copied, setCopied] = useState(false);
    const columnsRef = useRef(null);
    const dialogSizing = useDialogSizing('dsh-reader:compare-dialog-size');
    // Load model options once for the AI-fill selector.
    useEffect(() => {
        let cancelled = false;
        void apiRef.current.listModels().then((list) => {
            if (cancelled)
                return;
            setModels(list);
            setModelKey(preferredModelKey(list));
        });
        return () => { cancelled = true; };
    }, []);
    // Load every compare paper as a PDF document; destroy on unmount.
    useEffect(() => {
        let cancelled = false;
        const loaded = {};
        const tasks = papers.map(async (rel) => {
            const title = titleFromRel(rel);
            try {
                // Ranged load, same as the main stage: with several papers open at
                // once, downloading each whole is the difference between a usable
                // compare view and one that never finishes over a slow link.
                const doc = await getDocument({
                    url: fileUrl(root, rel),
                    disableAutoFetch: true,
                    cMapUrl: '/dsh-reader/assets/cmaps/',
                    cMapPacked: true,
                    standardFontDataUrl: '/dsh-reader/assets/standard_fonts/',
                }).promise;
                if (cancelled) {
                    void doc.destroy();
                    return;
                }
                loaded[rel] = { rel, title, doc, numPages: doc.numPages };
            }
            catch (error) {
                if (!cancelled) {
                    setFailedRels((prev) => (prev.includes(rel) ? prev : [...prev, rel]));
                    setDocsError(error instanceof Error ? error.message : String(error));
                }
            }
        });
        void Promise.all(tasks).then(() => {
            if (cancelled)
                return;
            setDocs(loaded);
            setPage(1);
        });
        return () => {
            cancelled = true;
            for (const item of Object.values(loaded)) {
                void item?.doc.destroy().catch(() => { });
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [root, papers.join('\u0000')]);
    // Abort any in-flight AI fill on close.
    useEffect(() => () => { abortRef.current?.abort(); }, []);
    // Fit scale: one shared scale so every column shows its current page at the
    // width of the narrowest column.
    const recomputeFit = useCallback(async () => {
        const columns = columnsRef.current;
        if (columns === null || columns.clientWidth <= 0)
            return;
        const perColumn = columns.clientWidth / Math.max(papers.length, 1);
        const avail = Math.max(perColumn - 20, 120);
        let scale = Infinity;
        for (const loaded of Object.values(docs)) {
            try {
                const proxy = await loaded.doc.getPage(1);
                const base = proxy.getViewport({ scale: 1 });
                scale = Math.min(scale, avail / base.width);
            }
            catch {
                // ignore a page-1 measurement failure; keep the current scale
            }
        }
        if (Number.isFinite(scale))
            setFitScale(Math.min(Math.max(scale, 0.4), 3));
    }, [docs, papers.length]);
    useEffect(() => { void recomputeFit(); }, [recomputeFit]);
    useEffect(() => {
        const columns = columnsRef.current;
        if (columns === null)
            return undefined;
        const observer = new ResizeObserver(() => void recomputeFit());
        observer.observe(columns);
        return () => observer.disconnect();
    }, [recomputeFit]);
    const maxPages = Math.min(...Object.values(docs).map((item) => item.numPages), 1);
    const current = Math.min(Math.max(page, 1), maxPages);
    const setCell = (rel, dim, value) => {
        setCells((prev) => ({ ...prev, [rel]: { ...(prev[rel] ?? {}), [dim]: value } }));
    };
    /** Ensure the full text of one paper is cached (host-side pdf.js extraction). */
    const fullTextOf = async (rel) => {
        const cacheKey = `${root}\u0000${rel}`;
        const cached = fullTextCache.get(cacheKey);
        if (cached !== undefined && cached !== '')
            return cached;
        const loaded = docs[rel];
        if (loaded === undefined)
            return null;
        const result = await apiRef.current.extractText(root, rel, 1, loaded.numPages);
        if (!result.ok || result.value.text === '')
            return null;
        fullTextCache.set(cacheKey, result.value.text);
        return result.value.text;
    };
    const runFill = useCallback(async (rel, dim) => {
        const key = fillKey(rel, dim);
        const loaded = docs[rel];
        if (root === '' || loaded === undefined || modelKey === '')
            return;
        const split = splitModelKey(modelKey);
        if (split === null)
            return;
        setFills((prev) => ({ ...prev, [key]: 'running' }));
        const controller = abortRef.current ?? new AbortController();
        abortRef.current = controller;
        try {
            const text = await fullTextOf(rel);
            if (text === null)
                throw new Error('no text');
            let accumulated = '';
            for await (const event of apiRef.current.ask({
                provider: split.provider,
                model: split.model,
                mode: 'template',
                text,
                scope: 'full',
                template: dim,
            }, controller.signal)) {
                if (event == null)
                    continue;
                if (event.kind === 'delta') {
                    accumulated += event.text;
                    setCell(rel, dim, accumulated);
                }
                else if (event.kind === 'error') {
                    throw new Error(event.message);
                }
            }
            setFills((prev) => ({ ...prev, [key]: 'done' }));
        }
        catch (caught) {
            if (!controller.signal.aborted) {
                setFills((prev) => ({ ...prev, [key]: 'error' }));
            }
        }
    }, [root, docs, modelKey]);
    /** Fill every empty dimension cell of every paper (small concurrency pool). */
    const fillAll = useCallback(async () => {
        const dims = compareDimensionsFor(compareSet);
        const work = [];
        for (const paper of papers) {
            for (const dim of dims) {
                const currentValue = cells[paper]?.[dim]?.trim() ?? '';
                if (currentValue === '')
                    work.push([paper, dim]);
            }
        }
        if (work.length === 0)
            return;
        setFillMessage(`${t('compare.filling')} ${work.length}`);
        for (const [rel, dim] of work) {
            setFillMessage(`${t('compare.filling')} ${titleFromRel(rel)} · ${t(dimLabelKey(compareSet, dim))}`);
            await runFill(rel, dim);
        }
        setFillMessage('');
    }, [papers, cells, runFill, compareSet]);
    const dimensions = compareDimensionsFor(compareSet);
    const copyMarkdown = useCallback(() => {
        const labels = {};
        for (const dim of compareDimensionsFor(compareSet))
            labels[dim] = t(dimLabelKey(compareSet, dim));
        const md = assembleComparisonMarkdown(papers.map((rel) => ({ rel, title: titleFromRel(rel) })), cells, compareDimensionsFor(compareSet), labels);
        void navigator.clipboard?.writeText(md).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
        });
    }, [papers, cells, compareSet]);
    const saveMarkdown = useCallback(async () => {
        if (saving || root === '' || papers.length === 0)
            return;
        const labels = {};
        for (const dim of compareDimensionsFor(compareSet))
            labels[dim] = t(dimLabelKey(compareSet, dim));
        const md = assembleComparisonMarkdown(papers.map((rel) => ({ rel, title: titleFromRel(rel) })), cells, compareDimensionsFor(compareSet), labels);
        const name = papers.map(titleFromRel).join('+').slice(0, 60).replace(/[\\/:*?"<>|]/g, '-');
        const rel = `对比/${name}.comparison.md`;
        // Saving is a full overwrite of the same-named file: when one already
        // exists (an earlier run of the same set), ask before silently replacing.
        const exists = await apiRef.current.fileExists(root, rel);
        if (exists && !window.confirm(t('compare.overwriteConfirm')))
            return;
        setSaving(true);
        try {
            const result = await apiRef.current.writeMarkdown(root, rel, md);
            if (result.ok)
                store.reloadDir('对比');
            else
                setDocsError(result.error.message);
        }
        finally {
            setSaving(false);
        }
    }, [saving, root, papers, cells, store, compareSet]);
    const docsLoading = papers.some((rel) => docs[rel] === undefined && !failedRels.includes(rel));
    const hasAi = modelKey !== '' && Object.keys(docs).length > 0;
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.compareDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('compare.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), papers.length === 0 ? (_jsx("div", { className: css.notesEmpty, children: t('compare.empty') })) : (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.aiBar, children: [_jsx("button", { type: "button", className: css.pageBtn, disabled: current <= 1, onClick: () => setPage(Math.max(1, current - 1)), children: t('stage.prev') }), _jsx("span", { children: fill(t('stage.page'), { current, total: maxPages }) }), _jsx("button", { type: "button", className: css.pageBtn, disabled: current >= maxPages, onClick: () => setPage(Math.min(maxPages, current + 1)), children: t('stage.next') }), _jsx("input", { className: css.aiPageInput, type: "text", inputMode: "numeric", value: String(page), onChange: (event) => { const n = Number.parseInt(event.target.value, 10); if (Number.isFinite(n))
                                        setPage(n); } }), _jsx("span", { className: css.stageSpacer }), _jsxs("select", { className: css.aiSelect, value: modelCoupling.provider, disabled: models.length === 0, onChange: (event) => setModelKey(coupledModelSelect(models, `${event.target.value}${MODEL_KEY_SEP}`).effectiveKey), children: [modelCouplingGroups.map(([provider]) => (_jsx("option", { value: provider, children: providerLabel(provider, modelCouplingGroups.find(([p]) => p === provider)?.[1] ?? []) }, provider))), models.length === 0 && _jsx("option", { value: "", children: "\u2014" })] }), _jsxs("select", { className: css.aiSelect, value: modelKey, onChange: (event) => setModelKey(event.target.value), disabled: models.length === 0, children: [modelCoupling.models.map((model) => (_jsx("option", { value: modelKeyOf(model), children: modelLabel(model) }, modelKeyOf(model)))), models.length === 0 && _jsx("option", { value: "", children: "\u2014" })] })] }), docsError !== null && _jsx("div", { className: css.aiError, children: docsError }), docsLoading ? _jsx("div", { className: css.notesEmpty, children: t('stage.loading') }) : (_jsx("div", { className: css.columnsWrap, children: _jsx("div", { className: css.compareColumns, ref: columnsRef, children: papers.map((rel) => {
                                    const loaded = docs[rel];
                                    return (_jsxs("div", { className: css.compareCol, children: [_jsxs("div", { className: css.compareColHead, children: [_jsx("span", { className: css.compareColTitle, title: rel, children: loaded?.title ?? titleFromRel(rel) }), loaded !== undefined && (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => { store.openPdf(rel); onClose(); }, title: t('compare.openInReader'), children: t('compare.open') }))] }), _jsx("div", { className: css.compareColBody, children: loaded !== undefined && (_jsx(PdfPageForCompare, { doc: loaded.doc, page: current, scale: fitScale })) })] }, rel));
                                }) }) })), _jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('compare.dimsTitle') }), _jsxs("div", { className: css.aiModeBar, children: [_jsx("button", { type: "button", className: `${css.aiModeBtn} ${compareSet === 'paper' ? css.aiModeBtnActive : ''}`, onClick: () => setCompareSet('paper'), children: t('ai.tplSetPaper') }), _jsx("button", { type: "button", className: `${css.aiModeBtn} ${compareSet === 'survey' ? css.aiModeBtnActive : ''}`, onClick: () => setCompareSet('survey'), children: t('ai.tplSetSurvey') })] }), fillMessage !== '' && _jsx("span", { className: css.recommendProgress, children: fillMessage })] }), _jsx("div", { className: css.compareTable, children: dimensions.map((dim) => (_jsxs("div", { className: css.compareDimRow, children: [_jsx("div", { className: css.compareDimLabel, children: t(dimLabelKey(compareSet, dim)) }), papers.map((rel) => {
                                        const fill = fills[fillKey(rel, dim)];
                                        return (_jsxs("div", { className: css.compareCell, children: [_jsx("textarea", { className: css.compareCellInput, value: cells[rel]?.[dim] ?? '', onChange: (event) => setCell(rel, dim, event.target.value), placeholder: t('compare.cellPlaceholder'), spellCheck: false }), _jsx("button", { type: "button", className: css.pageBtn, disabled: !hasAi || fill === 'running' || !Object.prototype.hasOwnProperty.call(docs, rel), onClick: () => void runFill(rel, dim), title: t('compare.fillHint'), children: fill === 'running' ? t('ai.running') : t('compare.fill') })] }, rel));
                                    })] }, dim))) }), _jsxs("div", { className: css.aiActions, children: [_jsx("button", { type: "button", className: css.pageBtn, onClick: () => void fillAll(), disabled: !hasAi, children: t('compare.fillAll') }), _jsx("button", { type: "button", className: css.aiCopyBtn, onClick: copyMarkdown, children: copied ? t('ai.copied') : t('compare.copyMd') }), _jsx("button", { type: "button", className: css.aiCopyBtn, disabled: saving, onClick: () => void saveMarkdown(), children: saving ? t('note.saving') : t('compare.saveToLib') })] })] })), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
/** Read-only single-page surface for one compare column (PdfPage wired no-op). */
function PdfPageForCompare({ doc, page, scale }) {
    const noOp = useCallback(() => { }, []);
    return (_jsx(PdfPage, { page: page, doc: doc, scale: scale, docVersion: 0, comments: [], pendingMarks: [], armed: true, onRegister: noOp, onUnregister: noOp, onOpenComment: noOp, onRendered: noOp }));
}
/** Per-workspace full-text cache (root\u0000rel → extracted text). */
const fullTextCache = new Map();
