import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Notes-by-article view: a floating panel that aggregates every markdown note
 * in the library (`<article>.summary.md`, `<article>.annotations.md`, and
 * same-dir `评价.md`) under its article, plus unlinked notes. Clicking an
 * article or a note opens it in the reader stage. Pure client-side — it scans
 * the library recursively (reusing the list route) and groups by filename
 * conventions, no new host endpoint.
 * @module dsh-reader/client/components/NotesOverviewPanel
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { fill, t } from "../locales.js";
import { collectLibraryFiles, groupNotesByArticle } from "../notes-overview.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
/** Notes grouped by their article, in a resizable/fullscreen floating panel. */
export function NotesOverviewPanel({ store, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const [overview, setOverview] = useState(null);
    const [scanning, setScanning] = useState(true);
    const [error, setError] = useState(null);
    const dialogSizing = useDialogSizing('dsh-reader:notes-overview-dialog-size');
    useEffect(() => {
        let cancelled = false;
        const scan = async () => {
            if (state.root === '')
                return;
            setScanning(true);
            setError(null);
            try {
                const files = await collectLibraryFiles(new ReaderApi(), state.root, '');
                if (cancelled)
                    return;
                setOverview(groupNotesByArticle(files));
            }
            catch (caught) {
                if (!cancelled)
                    setError(caught instanceof Error ? caught.message : String(caught));
            }
            finally {
                if (!cancelled)
                    setScanning(false);
            }
        };
        void scan();
        return () => { cancelled = true; };
    }, [state.root]);
    const openEntry = (rel) => {
        store.openPdf(rel);
        onClose();
    };
    const articles = overview?.groups.length ?? 0;
    const notesCount = (overview?.groups.reduce((sum, group) => sum + group.notes.length, 0) ?? 0) + (overview?.orphans.length ?? 0);
    const progress = (rel) => state.progresses[rel];
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.notesDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('notes.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), overview !== null && (_jsxs("div", { className: css.notesStats, children: [fill(t('notes.articles'), { n: articles }), ' · ', fill(t('notes.notes'), { n: notesCount }), overview.orphans.length > 0 && ` · ${fill(t('notes.orphanCount'), { n: overview.orphans.length })}`] })), scanning && overview === null ? _jsx("div", { className: css.recommendEmpty, children: t('tree.loading') }) : null, error !== null && _jsx("div", { className: css.aiError, children: error }), overview !== null && overview.groups.length === 0 && overview.orphans.length === 0 && (_jsx("div", { className: css.recommendEmpty, children: t('notes.none') })), overview !== null && (overview.groups.length > 0 || overview.orphans.length > 0) && (_jsxs("div", { className: css.notesBody, children: [overview.groups.map((group) => {
                            const articleProgress = progress(group.article.rel);
                            return (_jsxs("div", { className: css.notesGroup, children: [_jsxs("button", { type: "button", className: css.notesArticle, onClick: () => openEntry(group.article.rel), title: t('notes.openArticle'), children: [_jsx("span", { className: css.notesArticleName, children: group.article.name }), articleProgress?.status === 'reading' && _jsx("span", { className: css.treeBadgeReading, children: t('tree.statusReading') }), articleProgress?.status === 'done' && _jsx("span", { className: css.treeBadgeDone, children: t('tree.statusDone') }), articleProgress?.starred === true && _jsx("span", { className: css.treeBadgeStar, children: '★' })] }), group.notes.map((note) => (_jsxs("button", { type: "button", className: css.notesRow, onClick: () => openEntry(note.rel), children: [_jsx("span", { className: css.notesCaret, children: '└' }), _jsx("span", { className: css.notesRowName, children: note.name })] }, note.rel)))] }, group.article.rel));
                        }), overview.orphans.length > 0 && (_jsxs("div", { className: css.notesGroup, children: [_jsx("div", { className: css.notesOrphanHead, children: t('notes.orphans') }), overview.orphans.map((note) => (_jsxs("button", { type: "button", className: css.notesRow, onClick: () => openEntry(note.rel), children: [_jsx("span", { className: css.notesCaret, children: '·' }), _jsx("span", { className: css.notesRowName, children: note.name }), _jsx("span", { className: css.notesRowPath, children: note.rel })] }, note.rel)))] }))] })), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
