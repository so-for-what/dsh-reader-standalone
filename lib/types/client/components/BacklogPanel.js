import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Backlog panel: the to-read queue (feature G) — every file the user marked
 * "加入待读", ordered by when they added it (most recent last is kept as
 * insertion order). Row actions: open in the reader, mark finished, remove
 * from the queue. The header also shows today's active reading minutes, the
 * same measure the reader's "今日 N 分钟" badge uses.
 * @module dsh-reader/client/components/BacklogPanel
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { aggregateReadtime } from "../../core/readtime.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
/** To-read queue + today's pace. */
export function BacklogPanel({ store, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const [todayMinutes, setTodayMinutes] = useState(0);
    const dialogSizing = useDialogSizing('dsh-reader:backlog-dialog-size');
    useEffect(() => {
        if (state.root === '')
            return;
        let cancelled = false;
        void new ReaderApi().readtimeList(state.root).then((result) => {
            if (!cancelled && result.ok) {
                setTodayMinutes(Math.floor(aggregateReadtime(result.value.records, Date.now()).todayMs / 60_000));
            }
        });
        return () => { cancelled = true; };
    }, [state.root]);
    const backlog = Object.values(state.progresses)
        .filter((record) => record.backlog === true)
        .sort((a, b) => a.updatedAt - b.updatedAt);
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.backlogDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('backlog.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), _jsx("div", { className: css.aiBar, children: _jsx("span", { className: css.kbStats, children: fill(t('backlog.stats'), { n: backlog.length, min: todayMinutes }) }) }), _jsxs("div", { className: css.backlogList, children: [backlog.length === 0 && _jsx("div", { className: css.notesEmpty, children: t('backlog.empty') }), backlog.map((record) => {
                            const name = record.rel.split('/').pop() ?? record.rel;
                            return (_jsxs("div", { className: css.backlogItem, children: [_jsxs("div", { className: css.backlogItemMain, children: [_jsx("span", { className: css.backlogItemName, title: record.rel, onClick: () => store.openPdf(record.rel), children: name }), _jsx("span", { className: css.backlogItemRel, children: record.rel }), record.status === 'done' && _jsx("span", { className: css.treeBadgeDone, children: t('tree.statusDone') }), record.status === 'reading' && _jsx("span", { className: css.treeBadgeReading, children: t('tree.statusReading') })] }), _jsxs("div", { className: css.backlogItemActions, children: [_jsx("button", { type: "button", className: css.pageBtn, onClick: () => store.openPdf(record.rel), children: t('tree.open') }), record.status !== 'done' && (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => void store.markStatus(record.rel, 'done'), children: t('tree.markDone') })), _jsx("button", { type: "button", className: css.noteDelete, onClick: () => void store.toggleBacklog(record.rel), children: t('backlog.remove') })] })] }, record.rel));
                        })] }), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
