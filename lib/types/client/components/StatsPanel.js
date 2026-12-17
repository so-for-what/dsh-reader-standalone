import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Reading statistics panel: library scale, progress distribution, recent
 * activity, total annotations, and a topic distribution approximated by
 * top-level directories. Pure client-side — it scans the library, reads the
 * per-workspace progress records from the store, and fetches each PDF's
 * annotation count asynchronously (best effort, so the panel renders before
 * the counts land).
 * @module dsh-reader/client/components/StatsPanel
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { fill, t } from "../locales.js";
import { collectLibraryFiles } from "../notes-overview.js";
import { computeStats } from "../stats.js";
import { aggregateReadtime } from "../../core/readtime.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
const COUNT_CONCURRENCY = 4;
/** Round a millisecond duration to whole minutes for display. */
function minutes(ms) {
    return Math.round(ms / 60_000);
}
/** Count annotations for every PDF with a small in-browser concurrency cap. */
async function countAnnotations(api, cwd, pdfs) {
    const counts = {};
    let cursor = 0;
    const workers = [];
    const worker = async () => {
        while (true) {
            const index = cursor;
            cursor += 1;
            if (index >= pdfs.length)
                return;
            const pdf = pdfs[index];
            const result = await api.listAnnotations(cwd, pdf.rel);
            if (result.ok)
                counts[pdf.rel] = result.value.length;
            else
                counts[pdf.rel] = 0;
        }
    };
    for (let i = 0; i < Math.min(COUNT_CONCURRENCY, pdfs.length); i += 1) {
        workers.push(worker());
    }
    await Promise.all(workers);
    return counts;
}
/** Reading statistics in a resizable/fullscreen floating panel. */
export function StatsPanel({ store, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const [stats, setStats] = useState(null);
    const [scanning, setScanning] = useState(true);
    const [error, setError] = useState(null);
    const [readtime, setReadtime] = useState(null);
    const dialogSizing = useDialogSizing('dsh-reader:stats-dialog-size');
    useEffect(() => {
        let cancelled = false;
        if (state.root === '')
            return undefined;
        const api = new ReaderApi();
        const load = async () => {
            setScanning(true);
            setError(null);
            try {
                // Both fetches are independent: reading-time records and the library
                // scan run once per open (or per root switch), in parallel.
                const filesPromise = collectLibraryFiles(api, state.root, '');
                const readtimePromise = api.readtimeList(state.root);
                const [files, readtimeResult] = await Promise.all([filesPromise, readtimePromise]);
                if (cancelled)
                    return;
                if (readtimeResult.ok) {
                    setReadtime(aggregateReadtime(readtimeResult.value.records, Date.now()));
                }
                const pdfs = files.filter((f) => /\.pdf$/i.test(f.name));
                const annotations = await countAnnotations(api, state.root, pdfs);
                if (cancelled)
                    return;
                // Latest progress snapshot (marking in the tree while open stays fresh
                // without re-scanning the library on every toggle).
                const progresses = store.getSnapshot().progresses;
                const records = readtimeResult.ok ? readtimeResult.value.records : {};
                setStats(computeStats(files, progresses, annotations, records));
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
        void load();
        return () => { cancelled = true; };
    }, [state.root, store]);
    const total = (stats?.readDone ?? 0) + (stats?.readReading ?? 0) + (stats?.readTodo ?? 0);
    const doneRatio = total > 0 ? Math.round(((stats?.readDone ?? 0) / total) * 100) : 0;
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.statsDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('stats.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), scanning && stats === null ? _jsx("div", { className: css.recommendEmpty, children: t('tree.loading') }) : null, error !== null && _jsx("div", { className: css.aiError, children: error }), stats !== null && (_jsxs("div", { className: css.statsBody, children: [_jsxs("div", { className: css.statsGrid, children: [_jsxs("div", { className: css.statsCell, children: [_jsx("div", { className: css.statsValue, children: stats.pdfCount }), _jsx("div", { className: css.statsLabel, children: t('stats.papers') })] }), _jsxs("div", { className: css.statsCell, children: [_jsx("div", { className: css.statsValue, children: stats.noteCount }), _jsx("div", { className: css.statsLabel, children: t('stats.notes') })] }), _jsxs("div", { className: css.statsCell, children: [_jsx("div", { className: css.statsValue, children: stats.annotations }), _jsx("div", { className: css.statsLabel, children: t('stats.annotations') })] }), _jsxs("div", { className: css.statsCell, children: [_jsx("div", { className: css.statsValue, children: stats.starred }), _jsx("div", { className: css.statsLabel, children: t('stats.starred') })] })] }), _jsxs("div", { className: css.statsSection, children: [_jsxs("div", { className: css.statsSectionTitle, children: [t('stats.readingProgress'), _jsx("span", { className: css.statsSub, children: fill(t('stats.doneRatio'), { n: doneRatio }) })] }), _jsx("div", { className: css.statsBarTrack, children: _jsx("div", { className: css.statsBarDone, style: { width: `${doneRatio}%` } }) }), _jsxs("div", { className: css.statsLegend, children: [_jsx("span", { children: fill(t('stats.done'), { n: stats.readDone }) }), _jsx("span", { children: fill(t('stats.reading'), { n: stats.readReading }) }), _jsx("span", { children: fill(t('stats.todo'), { n: stats.readTodo }) })] })] }), _jsxs("div", { className: css.statsSection, children: [_jsx("div", { className: css.statsSectionTitle, children: t('stats.recent') }), _jsxs("div", { className: css.statsLegend, children: [_jsx("span", { children: fill(t('stats.recent7d'), { n: stats.readRecent7d }) }), _jsx("span", { children: fill(t('stats.recent30d'), { n: stats.readRecent30d }) })] })] }), readtime !== null && (_jsxs("div", { className: css.statsSection, children: [_jsx("div", { className: css.statsSectionTitle, children: t('stats.time') }), _jsxs("div", { className: css.statsGridSmall, children: [_jsxs("div", { className: css.statsCellSmall, children: [_jsx("div", { className: css.statsValue, children: minutes(readtime.todayMs) }), _jsx("div", { className: css.statsLabel, children: t('stats.todayShort') })] }), _jsxs("div", { className: css.statsCellSmall, children: [_jsx("div", { className: css.statsValue, children: minutes(readtime.weekMs) }), _jsx("div", { className: css.statsLabel, children: t('stats.weekShort') })] }), _jsxs("div", { className: css.statsCellSmall, children: [_jsx("div", { className: css.statsValue, children: minutes(readtime.monthMs) }), _jsx("div", { className: css.statsLabel, children: t('stats.monthShort') })] }), _jsxs("div", { className: css.statsCellSmall, children: [_jsx("div", { className: css.statsValue, children: minutes(readtime.yearMs) }), _jsx("div", { className: css.statsLabel, children: t('stats.yearShort') })] }), _jsxs("div", { className: css.statsCellSmall, children: [_jsx("div", { className: css.statsValue, children: minutes(readtime.totalMs) }), _jsx("div", { className: css.statsLabel, children: t('stats.totalShort') })] })] }), _jsx("div", { className: css.statsSub, children: t('stats.timePolicy') })] })), stats.topDirs.length > 0 && (_jsxs("div", { className: css.statsSection, children: [_jsx("div", { className: css.statsSectionTitle, children: t('stats.topics') }), stats.topDirs.map(({ dir, count }) => (_jsxs("div", { className: css.statsTopic, children: [_jsx("span", { className: css.statsTopicName, children: dir }), _jsx("span", { className: css.statsTopicCount, children: count })] }, dir)))] }))] })), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
