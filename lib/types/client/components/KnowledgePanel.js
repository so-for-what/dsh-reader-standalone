import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Knowledge-base panel: shows every article's aggregated notes (summary /
 * annotations / review) grouped by article, offers "只在已读论文里提问" — an
 * ask mode restricted to the notes of papers the user has actually read
 * (status reading/done) — and one-click generation of a local knowledge base
 * markdown into `library/知识库/README.md` (feature C).
 * @module dsh-reader/client/components/KnowledgePanel
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { isReadStatus } from "../../core/knowledge.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
import { coupledModelSelect, groupModelsByProvider, MODEL_KEY_SEP, preferredModelKey, modelKeyOf, modelLabel, providerLabel, splitModelKey } from "../model-select.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
/** Knowledge accretion panel (C). */
export function KnowledgePanel({ store, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const apiRef = useRef(null);
    apiRef.current ??= new ReaderApi();
    const abortRef = useRef(null);
    const [collection, setCollection] = useState(null);
    const [error, setError] = useState(null);
    const [models, setModels] = useState([]);
    const [modelKey, setModelKey] = useState('');
    // The coupled provider→model selects derive from the same key the run path persists.
    const modelCoupling = coupledModelSelect(models, modelKey);
    const modelCouplingGroups = groupModelsByProvider(models);
    const [question, setQuestion] = useState('');
    const [answer, setAnswer] = useState('');
    const [asking, setAsking] = useState(false);
    const [generating, setGenerating] = useState(false);
    const [generatedFile, setGeneratedFile] = useState(null);
    const [copied, setCopied] = useState(false);
    const dialogSizing = useDialogSizing('dsh-reader:knowledge-dialog-size');
    useEffect(() => {
        let cancelled = false;
        if (state.root === '')
            return undefined;
        void apiRef.current.kbCollect(state.root).then((result) => {
            if (cancelled)
                return;
            if (result.ok)
                setCollection(result.value);
            else
                setError(result.error.message);
        });
        void apiRef.current.listModels().then((list) => {
            if (!cancelled) {
                setModels(list);
                setModelKey(preferredModelKey(list));
            }
        });
        return () => { cancelled = true; };
    }, [state.root]);
    // Abort an in-flight KB ask when the panel closes.
    useEffect(() => () => { abortRef.current?.abort(); }, []);
    const ask = useCallback(async () => {
        const q = question.trim();
        if (q === '' || state.root === '' || modelKey === '' || asking)
            return;
        const split = splitModelKey(modelKey);
        if (split === null)
            return;
        const controller = new AbortController();
        abortRef.current = controller;
        setAsking(true);
        setError(null);
        setAnswer('');
        try {
            for await (const event of apiRef.current.kbAsk({ cwd: state.root, provider: split.provider, model: split.model, question: q }, controller.signal)) {
                if (event == null)
                    continue;
                if (event.kind === 'delta')
                    setAnswer((prev) => prev + event.text);
                else if (event.kind === 'error')
                    setError(event.message);
            }
        }
        catch (caught) {
            if (!controller.signal.aborted)
                setError(caught instanceof Error ? caught.message : String(caught));
        }
        finally {
            abortRef.current = null;
            setAsking(false);
        }
    }, [question, state.root, modelKey, asking]);
    const generate = useCallback(async () => {
        if (generating || state.root === '')
            return;
        // Generating is a full overwrite of 知识库/README.md: when one already
        // exists, ask before silently replacing its contents.
        const target = '知识库/README.md';
        const exists = await apiRef.current.fileExists(state.root, target);
        if (exists && !window.confirm(t('kb.overwriteConfirm')))
            return;
        setGenerating(true);
        setError(null);
        setGeneratedFile(null);
        try {
            const result = await apiRef.current.kbGenerate(state.root);
            if (result.ok) {
                setGeneratedFile(result.value.file);
                store.reloadDir('知识库');
            }
            else {
                setError(result.error.message);
            }
        }
        catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught));
        }
        finally {
            setGenerating(false);
        }
    }, [generating, state.root, store]);
    const copyAnswer = useCallback(() => {
        if (answer === '')
            return;
        void navigator.clipboard?.writeText(answer).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
        });
    }, [answer]);
    const articles = collection?.articles ?? [];
    const stats = {
        articles: articles.length,
        notes: articles.reduce((sum, article) => sum + article.notes.length, 0),
        read: articles.filter((article) => isReadStatus(article.status)).length,
    };
    const [openRels, setOpenRels] = useState({});
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.knowledgeDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('kb.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), error !== null && _jsx("div", { className: css.aiError, children: error }), collection === null && error === null && _jsx("div", { className: css.notesEmpty, children: t('tree.loading') }), collection !== null && (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.kbStats, children: fill(t('kb.stats'), { articles: stats.articles, notes: stats.notes, read: stats.read }) }), _jsx("span", { className: css.stageSpacer }), _jsx("button", { type: "button", className: css.pageBtn, disabled: generating || stats.articles === 0, onClick: () => void generate(), children: generating ? t('note.saving') : t('kb.generate') })] }), generatedFile !== null && _jsxs("div", { className: css.kbGenerated, children: [t('kb.generatedTo'), " ", generatedFile] }), _jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('kb.askLabel') }), _jsx("input", { className: css.aiQuestion, value: question, onChange: (event) => setQuestion(event.target.value), placeholder: t('kb.askPlaceholder'), spellCheck: false }), _jsxs("select", { className: css.aiSelect, value: modelCoupling.provider, disabled: models.length === 0, onChange: (event) => setModelKey(coupledModelSelect(models, `${event.target.value}${MODEL_KEY_SEP}`).effectiveKey), children: [modelCouplingGroups.map(([provider, groupModels]) => (_jsx("option", { value: provider, children: providerLabel(provider, groupModels) }, provider))), models.length === 0 && _jsx("option", { value: "", children: "\u2014" })] }), _jsxs("select", { className: css.aiSelect, value: modelKey, onChange: (event) => setModelKey(event.target.value), disabled: models.length === 0, children: [modelCoupling.models.map((model) => (_jsx("option", { value: modelKeyOf(model), children: modelLabel(model) }, modelKeyOf(model)))), models.length === 0 && _jsx("option", { value: "", children: "\u2014" })] }), _jsx("button", { type: "button", className: css.aiRunBtn, disabled: asking || question.trim() === '' || modelKey === '' || stats.read === 0, onClick: () => void ask(), children: asking ? t('ai.running') : t('kb.askRun') })] }), stats.read === 0 && _jsx("div", { className: css.aiMdHint, children: t('kb.askNoRead') }), answer !== '' && (_jsxs("div", { className: css.kbAnswer, children: [_jsxs("div", { className: css.ocrResultHead, children: [_jsx("span", { children: t('kb.answer') }), _jsx("button", { type: "button", className: css.aiCopyBtn, onClick: copyAnswer, children: copied ? t('ai.copied') : t('ai.copy') })] }), _jsx(MarkdownRenderer, { markdown: answer })] })), _jsxs("div", { className: css.kbArticles, children: [stats.articles === 0 && _jsx("div", { className: css.notesEmpty, children: t('kb.empty') }), articles.map((article) => (_jsx(KbArticleRow, { article: article, open: openRels[article.rel] === true, onToggle: () => setOpenRels((prev) => ({ ...prev, [article.rel]: !(prev[article.rel] === true) })), onOpenArticle: () => store.openPdf(article.rel) }, article.rel)))] })] })), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
/** One article group: title + status, expand to read the notes inline. */
function KbArticleRow({ article, open, onToggle, onOpenArticle }) {
    const statusLabel = article.status === 'reading' ? t('tree.statusReading') : article.status === 'done' ? t('tree.statusDone') : t('stats.todo');
    const read = isReadStatus(article.status);
    return (_jsxs("div", { className: css.kbArticle, children: [_jsxs("div", { className: css.kbArticleHead, children: [_jsxs("button", { type: "button", className: css.kbArticleToggle, onClick: onToggle, children: [_jsx("span", { className: css.treeCaret, children: open ? 'v' : '>' }), _jsx("span", { className: css.kbArticleTitle, children: article.title }), _jsx("span", { className: read ? css.searchLibBadge : css.recommendSkipped, children: statusLabel }), _jsx("span", { className: css.kbArticleCount, children: article.notes.length })] }), _jsx("button", { type: "button", className: css.pageBtn, onClick: onOpenArticle, title: t('kb.openArticle'), children: t('notes.openArticle') })] }), open && (_jsx("div", { className: css.kbArticleBody, children: article.notes.map((note) => (_jsxs("div", { className: css.kbNote, children: [_jsx("div", { className: css.kbNoteName, children: note.name }), _jsx("div", { className: css.kbNoteContent, children: _jsx(MarkdownRenderer, { markdown: note.content }) })] }, note.name))) }))] }));
}
