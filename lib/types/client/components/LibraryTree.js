import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Library tree: recursive directory browser over the library store's cached
 * listings. Only directories and readable files (pdf + md) appear. Each row
 * carries a hover menu for in-library file management — move, copy, delete
 * (to the recycle bin) and permanent expunge (trash items only). Move/copy
 * pick a destination from a directory-tree picker fed by the store.
 * @module dsh-reader/client/components/LibraryTree
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { t } from "../locales.js";
import css from '../styles/reader.module.css';
/** The directory part of a rel path ('' at the library root). */
function dirOf(rel) {
    const index = rel.lastIndexOf('/');
    return index > 0 ? rel.slice(0, index) : '';
}
/** Whether a file name is a PDF (articles carry a stable searchable title). */
function isPdfName(name) {
    return /\.pdf$/i.test(name);
}
/** Turn a file name into a searchable article title. */
function titleFromName(name) {
    return name.replace(/\.(pdf|md)$/i, '').replace(/[-_]+/g, ' ').trim();
}
/** One row (dir or file) plus its hover menu and target picker. */
function Row({ entry, depth, store }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const expanded = state.expanded.includes(entry.path);
    const selected = state.selected === entry.path;
    const inTrash = entry.path.startsWith('.trash/');
    const inCompare = state.compareSet.includes(entry.path);
    const comparePickable = state.compareMode && entry.kind === 'file' && isPdfName(entry.name);
    const [menuOpen, setMenuOpen] = useState(false);
    const [error, setError] = useState(null);
    // Success feedback for the index sync (which changes no file in the tree, so
    // without a line of text the click would look like it did nothing).
    const [note, setNote] = useState(null);
    const [pending, setPending] = useState(null);
    const menuRef = useRef(null);
    // Close the menu when clicking elsewhere.
    useEffect(() => {
        if (!menuOpen)
            return undefined;
        const onDocClick = (event) => {
            const el = event.target;
            if (el instanceof Element && menuRef.current !== null && menuRef.current.contains(el))
                return;
            setMenuOpen(false);
        };
        document.addEventListener('mousedown', onDocClick);
        return () => document.removeEventListener('mousedown', onDocClick);
    }, [menuOpen]);
    const onClick = () => {
        if (menuOpen)
            return;
        if (comparePickable) {
            store.toggleCompare(entry.path);
            return;
        }
        if (entry.kind === 'dir')
            store.toggleDir(entry.path);
        else
            store.openPdf(entry.path);
    };
    // Staging (tmp/) files — except the area's own README — can be promoted into
    // their own per-article folder under the formal archive with one click.
    const promotable = entry.kind === 'file' && entry.path.startsWith('tmp/') && !entry.name.toLowerCase().endsWith('readme.md');
    const closeMenu = () => {
        setMenuOpen(false);
        setError(null);
        setNote(null);
    };
    const run = async (op) => {
        setError(null);
        setNote(null);
        const ok = await op();
        if (!ok)
            setError(state.annotationsError ?? t('tree.opFailed'));
        else
            closeMenu();
    };
    /**
     * Reconcile this directory's review index (正式/评价.md, tmp/待读清单.md).
     *
     * Stays out of `run` on purpose: the menu must report what the pass did
     * (added / dropped entries) instead of closing as if nothing happened.
     */
    const syncReview = async () => {
        setError(null);
        setNote(null);
        const report = await store.syncReview(entry.path);
        if (report === null) {
            setError(state.annotationsError ?? t('tree.opFailed'));
            return;
        }
        const synced = report.synced ?? 0;
        // A pass that only copied verdicts between the two halves is still news —
        // it is exactly what the "why did my table not update" complaint was about.
        if (report.added.length === 0 && report.removed.length === 0 && synced === 0) {
            setNote(t('tree.reviewSyncedNone'));
            return;
        }
        // The dictionary owns the wording; the counts are formatted here.
        setNote(t('tree.reviewSynced')
            .replace('{added}', String(report.added.length))
            .replace('{removed}', String(report.removed.length))
            .replace('{synced}', String(synced)));
    };
    const rowClass = [css.treeRow, selected ? css.treeRowSelected : ''].filter(Boolean).join(' ');
    // Reading progress of this file (status badge + star in the row).
    const progress = entry.kind === 'file' ? state.progresses[entry.path] : undefined;
    return (_jsxs("div", { className: css.treeRowWrap, children: [_jsxs("div", { className: css.treeRowLine, style: { paddingLeft: `${6 + depth * 14}px` }, children: [_jsxs("button", { type: "button", className: rowClass, onClick: onClick, children: [_jsx("span", { className: css.treeCaret, children: entry.kind === 'dir' ? (expanded ? 'v' : '>') : '' }), _jsx("span", { className: css.treeName, children: entry.name }), progress !== undefined && progress.status === 'reading' && (_jsx("span", { className: css.treeBadgeReading, title: t('tree.statusReading'), children: t('tree.statusReading') })), progress !== undefined && progress.status === 'done' && (_jsx("span", { className: css.treeBadgeDone, title: t('tree.statusDone'), children: t('tree.statusDone') })), progress?.starred === true && (_jsx("span", { className: css.treeBadgeStar, title: t('tree.starTitle'), children: '★' })), progress?.backlog === true && (_jsx("span", { className: css.treeBadgeBacklog, title: t('backlog.badgeTitle'), children: '待' })), inCompare && (_jsx("span", { className: css.treeBadgeCompare, title: t('compare.inSet'), children: '[x]' }))] }), _jsx("button", { type: "button", className: css.treeRowMenuBtn, title: t('tree.opMenu'), onClick: (event) => { event.stopPropagation(); setMenuOpen((prev) => !prev); }, children: '···' })] }), menuOpen && (_jsxs("div", { className: css.treeMenu, ref: menuRef, children: [_jsx("div", { className: css.treeMenuHeader, children: entry.name }), entry.kind === 'file' && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => { store.openPdf(entry.path); closeMenu(); }, children: t('tree.open') })), entry.kind === 'file' && isPdfName(entry.name) && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => { const title = titleFromName(entry.name); if (title !== '')
                            store.requestSimilar(title); closeMenu(); }, children: t('recommend.similar') })), entry.kind === 'file' && progress?.status !== 'reading' && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => void run(() => store.markStatus(entry.path, 'reading').then(() => true)), children: t('tree.markReading') })), entry.kind === 'file' && progress?.status !== 'done' && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => void run(() => store.markStatus(entry.path, 'done').then(() => true)), children: t('tree.markDone') })), entry.kind === 'file' && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => void run(() => store.toggleStar(entry.path).then(() => true)), children: progress?.starred === true ? t('tree.unstar') : t('tree.star') })), entry.kind === 'file' && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => void run(() => store.toggleBacklog(entry.path).then(() => true)), children: progress?.backlog === true ? t('backlog.remove') : t('backlog.add') })), entry.kind === 'file' && isPdfName(entry.name) && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => { store.toggleCompare(entry.path); closeMenu(); }, children: inCompare ? t('compare.remove') : t('compare.add') })), promotable && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => void run(() => store.promoteFile(entry.path)), children: t('tree.promoteToFormal') })), entry.kind === 'dir' && (_jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => void syncReview(), children: t('tree.syncReview') })), _jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => { setPending({ op: 'move', src: entry.path }); setMenuOpen(false); }, children: t('tree.move') }), _jsx("button", { type: "button", className: css.treeMenuItem, onClick: () => { setPending({ op: 'copy', src: entry.path }); setMenuOpen(false); }, children: t('tree.copy') }), inTrash
                        ? (_jsx("button", { type: "button", className: `${css.treeMenuItem} ${css.treeMenuDanger}`, onClick: () => void run(() => store.purgeFile(entry.path)), children: t('tree.expunge') }))
                        : (_jsx("button", { type: "button", className: `${css.treeMenuItem} ${css.treeMenuDanger}`, onClick: () => void run(() => store.trashFile(entry.path)), children: t('tree.delete') })), error !== null && _jsx("div", { className: css.treeMenuError, children: error }), note !== null && _jsx("div", { className: css.treeMenuNote, children: note })] })), entry.kind === 'dir' && expanded && ((state.dirs[entry.path] ?? []).map((child) => (_jsx(Row, { entry: child, depth: depth + 1, store: store }, child.path)))), pending !== null && (_jsx(TargetPicker, { store: store, title: pending.op === 'move' ? t('tree.pickMoveTarget') : t('tree.pickCopyTarget'), onPick: (target) => {
                    const src = pending.src;
                    void run(() => pending.op === 'move'
                        ? store.moveFile(src, target)
                        : store.copyFile(src, target)).then(() => setPending(null));
                }, onCancel: () => setPending(null) }))] }));
}
/** Directory-tree picker overlay (dirs only) for the move/copy destination. */
function TargetPicker({ store, title, onPick, onCancel }) {
    return (_jsx("div", { className: css.targetOverlay, onClick: onCancel, children: _jsxs("div", { className: css.targetBox, onClick: (event) => event.stopPropagation(), children: [_jsxs("div", { className: css.targetHeader, children: [_jsx("span", { children: title }), _jsx("button", { type: "button", className: css.targetClose, onClick: onCancel, children: t('note.cancel') })] }), _jsx("div", { className: css.targetPicks, children: _jsx(TargetDirTree, { store: store, parent: "", depth: 0, onPick: onPick }) })] }) }));
}
/** Recursive directory renderer for the target picker. */
function TargetDirTree({ store, parent, depth, onPick }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const [open, setOpen] = useState(parent === '');
    const dirs = state.dirs[parent];
    useEffect(() => {
        if (open && dirs === undefined) {
            void store.reloadDir(parent);
        }
    }, [open, dirs, parent, store]);
    const children = (dirs ?? []).filter((entry) => entry.kind === 'dir');
    return (_jsxs("div", { children: [_jsxs("div", { className: css.targetDirRow, style: { paddingLeft: `${4 + depth * 16}px` }, children: [_jsxs("button", { type: "button", className: css.targetDirBtn, onClick: () => setOpen((prev) => !prev), children: [_jsx("span", { className: css.treeCaret, children: open ? 'v' : '>' }), _jsx("span", { className: css.treeName, children: parent === '' ? t('tree.libraryRoot') : basename(parent) })] }), _jsx("button", { type: "button", className: css.targetPickBtn, onClick: () => onPick(parent), children: t('tree.pickHere') })] }), open && children.map((child) => (_jsx(TargetDirTree, { store: store, parent: child.path, depth: depth + 1, onPick: onPick }, child.path)))] }));
}
/** Basename of a rel dir path. */
function basename(rel) {
    const index = rel.lastIndexOf('/');
    return index >= 0 ? rel.slice(index + 1) : rel;
}
/** The library tree plus its loading/empty states. */
export function LibraryTree({ store }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const rootEntries = state.dirs[''];
    // No workspace at all: `ensureDir` never runs, so the tree would sit on
    // “loading” forever. Say what is actually missing instead.
    if (state.root === '') {
        return _jsx("div", { className: css.treeEmpty, children: t('view.noWorkspace') });
    }
    if (state.missing) {
        return _jsx("div", { className: css.treeEmpty, children: t('view.libraryMissing') });
    }
    if (rootEntries === undefined) {
        return _jsx("div", { className: css.treeEmpty, children: t('tree.loading') });
    }
    if (rootEntries.length === 0) {
        return _jsx("div", { className: css.treeEmpty, children: t('view.empty') });
    }
    const compareReady = state.compareSet.length >= 2;
    return (_jsxs("div", { children: [_jsxs("div", { className: css.compareBar, children: [_jsxs("label", { className: css.recommendCheck, children: [_jsx("input", { type: "checkbox", checked: state.compareMode, onChange: (event) => store.setCompareMode(event.target.checked) }), _jsx("span", { children: t('compare.pickMode') })] }), _jsxs("span", { className: css.compareCount, children: [state.compareSet.length, "/4"] }), _jsx("button", { type: "button", className: `${css.pageBtn} ${css.compareGoBtn}`, disabled: !compareReady, onClick: () => store.requestCompare(), children: t('compare.start') }), state.compareSet.length > 0 && (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => store.clearCompare(), children: t('compare.clear') }))] }), rootEntries.map((entry) => (_jsx(Row, { entry: entry, depth: 0, store: store }, entry.path)))] }));
}
