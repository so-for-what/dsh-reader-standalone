import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Outline panel: renders the PDF's document outline (bookmarks) from pdf.js
 * `getOutline()` and jumps to the target page on click. When the PDF carries
 * no embedded bookmarks (common for exported papers), it falls back to the
 * host's auto-outline route, which heuristically detects section headings from
 * font sizes — so navigation still works on bookmark-less PDFs. Page
 * navigation goes through the library store's `goToPage`, so the panel is
 * decoupled from the renderer (single-page or continuous-scroll).
 * @module dsh-reader/client/components/OutlinePanel
 */
import { useEffect, useState } from 'react';
import { ReaderApi } from "../api.js";
import { t } from "../locales.js";
import css from '../styles/reader.module.css';
/** Resolve one outline dest to a 1-based page, or undefined when impossible. */
async function resolvePage(doc, dest) {
    if (dest === null || dest === undefined)
        return undefined;
    try {
        // Named destination ("nameddest"): look it up from the document.
        const resolved = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
        if (resolved === null)
            return undefined;
        const ref = Array.isArray(resolved) ? resolved[0] : resolved;
        if (ref === null || ref === undefined || typeof ref !== 'object')
            return undefined;
        const index = await doc.getPageIndex(ref);
        return index + 1;
    }
    catch {
        return undefined;
    }
}
/** Resolve a whole outline subtree into rows (parallel, shallow-first). */
async function resolveOutline(doc, nodes, depth) {
    const rows = [];
    for (const node of nodes) {
        const page = await resolvePage(doc, node.dest ?? null);
        const children = node.items === undefined || node.items.length === 0
            ? []
            : await resolveOutline(doc, node.items, depth + 1);
        rows.push({ title: node.title, page, depth, children });
    }
    return rows;
}
/**
 * Build a nested tree from the host's flat auto-outline rows. Level 1 rows sit
 * at the top; deeper numbered levels (1.1, 1.2 …) nest under the preceding
 * shallower row.
 */
function buildAutoTree(rows) {
    const tree = [];
    const stack = [];
    const ensureLevel = (level) => Math.min(Math.max(level, 1), 6);
    for (const item of rows) {
        const level = ensureLevel(item.level);
        const row = { title: item.title, page: item.page, depth: level - 1, children: [] };
        while (stack.length > 0 && stack[stack.length - 1].level >= level)
            stack.pop();
        if (stack.length === 0) {
            tree.push(row);
        }
        else {
            stack[stack.length - 1].row.children.push(row);
        }
        stack.push({ level, row });
    }
    return tree;
}
/** Clamp row depths so nested rows keep their real indentation level. */
function clampDepth(rows, depth) {
    return rows.map((row) => ({ ...row, depth, children: clampDepth(row.children, depth + 1) }));
}
/** Recursive row renderer. */
function OutlineRows({ rows, store, onClose }) {
    const [open, setOpen] = useState({});
    if (rows.length === 0)
        return null;
    const toggle = (key) => setOpen((prev) => ({ ...prev, [key]: !prev[key] }));
    return (_jsx(_Fragment, { children: rows.map((row, index) => {
            const key = `${row.depth}-${index}-${row.title}`;
            const hasChildren = row.children.length > 0;
            const expanded = open[key] !== false;
            return (_jsxs("div", { children: [_jsxs("button", { type: "button", className: css.outlineRow, style: { paddingLeft: `${8 + row.depth * 14}px` }, disabled: row.page === undefined, title: row.page === undefined ? t('outline.noDest') : `${t('stage.page')} ...`, onClick: () => {
                            if (row.page === undefined)
                                return;
                            onClose();
                            store.goToPage(row.page);
                        }, children: [hasChildren
                                ? _jsx("span", { className: css.treeCaret, onClick: (event) => { event.stopPropagation(); toggle(key); }, children: expanded ? 'v' : '>' })
                                : _jsx("span", { className: css.treeCaret }), _jsx("span", { className: css.treeName, children: row.title }), row.page !== undefined && _jsxs("span", { className: css.outlinePage, children: ["P", row.page] })] }), hasChildren && expanded && (_jsx(OutlineRows, { rows: row.children, store: store, onClose: onClose }))] }, key));
        }) }));
}
/** The document-outline viewer (embedded bookmarks, then auto-extraction). */
export function OutlinePanel({ store, doc, onClose }) {
    const [rows, setRows] = useState(null);
    const [auto, setAuto] = useState(false);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        let cancelled = false;
        setRows(null);
        setFailed(false);
        setAuto(false);
        const loadAuto = () => {
            const snapshot = store.getSnapshot();
            if (snapshot.root === '' || snapshot.selected === null) {
                if (!cancelled)
                    setRows([]);
                return;
            }
            new ReaderApi().autoOutline(snapshot.root, snapshot.selected).then((result) => {
                if (cancelled)
                    return;
                if (!result.ok || result.value.rows.length === 0) {
                    setRows([]);
                    return;
                }
                setRows(clampDepth(buildAutoTree(result.value.rows), 0));
                setAuto(true);
            }).catch(() => {
                if (!cancelled)
                    setRows([]);
            });
        };
        doc.getOutline().then(async (outline) => {
            if (cancelled)
                return;
            const nodes = (outline ?? []);
            if (nodes.length === 0) {
                setAuto(true);
                loadAuto();
                return;
            }
            setRows(await resolveOutline(doc, nodes, 0));
        }).catch(() => {
            if (!cancelled) {
                setFailed(true);
                loadAuto();
            }
        });
        return () => { cancelled = true; };
    }, [doc, store]);
    return (_jsx("div", { className: css.outlinePanel, onClick: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: css.outlineBox, children: [_jsxs("div", { className: css.outlineHeader, children: [_jsx("span", { children: t('outline.title') }), auto && _jsx("span", { className: css.outlineAutoTag, children: t('outline.auto') }), _jsx("button", { type: "button", className: css.treeMenuBtnDummy, onClick: onClose, children: t('ai.close') })] }), _jsx("div", { className: css.outlineBody, children: failed
                        ? _jsx("div", { className: css.notesEmpty, children: t('outline.failed') })
                        : rows === null
                            ? _jsx("div", { className: css.treeEmpty, children: t('tree.loading') })
                            : rows.length === 0
                                ? _jsx("div", { className: css.notesEmpty, children: auto ? t('outline.autoEmpty') : t('outline.empty') })
                                : _jsx(OutlineRows, { rows: rows, store: store, onClose: onClose }) })] }) }));
}
